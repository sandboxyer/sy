#!/usr/bin/env node
// test_sydb_api.js - SyDB 100% HTTP API test suite (pure vanilla Node.js, ES modules, zero dependencies)
//
// Merges every step of test_sydb.c and newtest.c into 3 API-only levels:
//   Level 1 (default, zero args) - STANDARD:      smoke, database/collection/instance/command/error suites,
//                                                 security, schema, query language, integrity, edge cases,
//                                                 performance, basic concurrency
//   Level 2                      - COMPREHENSIVE: high concurrency, durability & crash recovery,
//                                                 large dataset performance, recovery & restart
//   Level 3                      - EXTREME:       stress, data corruption, mixed workload, long running,
//                                                 consistency, fault injection, chaos, extreme boundaries
//   --all runs levels 1, 2 and 3 in sequence.
//   --log writes a numbered JSON summary of every step.
//   --reqs runs a separate THROUGHPUT test (requests per second) instead of the levels above. It works with
//   --output / --log and is tuned with --reqs=SECONDS (or --reqs-duration=S, seconds per phase) and --reqs-workers=N.
//
// --redis runs EXACTLY the same levels / --reqs / --log / --output / --long / --view against a Redis server instead
// of the SyDB servers (every other argument keeps working as usual). See "REDIS BACKEND" below and --help.
//
// Everything is driven through the SyDB HTTP API. File-level checks (magic number, header counts,
// stale lock, corruption) are only executed when the data directory is locally accessible
// (managed server or --base-dir) and are skipped otherwise.
//
// Programmatic usage (no CLI / no args):
//   import SyDBApiTest from './test_sydb_api.js';
//   const report = await SyDBApiTest.run();                         // level 1
//   const report2 = await SyDBApiTest.run({ level: 2, log: true }); // level 2 + JSON log
//   const all = await SyDBApiTest.runAll({ silent: true });         // levels 1,2,3
//
// NOTE about SyDB routing: GET .../instances is routed to the schema handler when the request path
// contains "/schema", so test database and collection names never start with "schema".

import fs from 'fs';
import path from 'path';
import http from 'http';
import os from 'os';
import net from 'net';
import crypto from 'crypto';
import readline from 'readline';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';

const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = path.dirname(THIS_FILE);

const TOOL_NAME = 'test_sydb_api.js';
const TOOL_VERSION = '1.0.0';
const FILE_MAGIC_NUMBER = 0x53594442;
const FILE_VERSION_NUMBER = 2;
const FILE_HEADER_SIZE = 136;
const DEFAULT_MANAGED_PORT = 8080;
const DEFAULT_BASE_DIR = '/tmp/sydb_test';
const UUID_REGEX = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

const CATEGORY = {
    SMOKE: 'SMOKE',
    DURABILITY: 'DURABILITY',
    CONCURRENCY: 'CONCURRENCY',
    QUERY: 'QUERY',
    SCHEMA: 'SCHEMA',
    SECURITY: 'SECURITY',
    PERFORMANCE: 'PERFORMANCE',
    INTEGRITY: 'INTEGRITY',
    EDGE: 'EDGE',
    RECOVERY: 'RECOVERY'
};

const CATEGORY_LABELS = {
    SMOKE: 'Smoke Tests',
    DURABILITY: 'Durability',
    CONCURRENCY: 'Concurrency',
    QUERY: 'Query Language',
    SCHEMA: 'Schema Enforcement',
    SECURITY: 'Security',
    PERFORMANCE: 'Performance',
    INTEGRITY: 'Data Integrity',
    EDGE: 'Edge Cases',
    RECOVERY: 'Recovery'
};

const LEVEL_NAMES = { 1: 'STANDARD', 2: 'COMPREHENSIVE', 3: 'EXTREME', 4: 'THROUGHPUT' };

// ==================== GLOBAL RESULT STORE (--long / --view) ====================

const RESULT_TYPES = ['reqs', 'level1', 'level2', 'level3', 'all', 'dual'];

function globalResultsDir() {
    if (process.env.SYDB_TEST_RESULTS_DIR) return path.resolve(process.env.SYDB_TEST_RESULTS_DIR);
    return path.join(os.homedir(), '.sydb_api_test', 'results');
}

function resultTypeOf(opts) {
    return opts.dual ? 'dual' : (opts.reqs ? 'reqs' : (opts.all ? 'all' : `level${opts.level}`));
}

// ==================== DUAL MODE (--dual): SyDB vs Redis, ONE row per iteration ====================
// The normal REQ/S PER STEP columns hold the SyDB (C or NODEJS) values, the REDIS REQ/S PER STEP columns hold the
// Redis values of the same steps, and % DIFF holds (SyDB - Redis) / Redis * 100 (+ = SyDB faster, - = Redis faster).

const DUAL_PHASE_ORDER = ['BASELINE', 'INSERT', 'READ', 'MIXED'];
const DUAL_SEP = ' │ ';

// "+12.3%" / "-4.0%" / "-" (no data)
function dualDiffText(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '-';
    const number = Number(value);
    return `${number > 0 ? '+' : ''}${Math.abs(number) >= 1000 ? number.toFixed(0) : number.toFixed(1)}%`;
}

function dualRpsText(value) {
    return value === null || value === undefined ? '-' : throughputFormat(Math.round(Number(value) || 0));
}

function dualPhaseOf(record, name) {
    return record && record.dual && Array.isArray(record.dual.phases)
        ? record.dual.phases.find((p) => p.phase === name) : undefined;
}

// Extra --view blocks after the normal columns: [REDIS REQ/S PER STEP] and [% DIFF SYDB VS REDIS]
function dualColumnParts(phaseOrder, phaseWidth) {
    const half = phaseOrder.map((name) => name.padStart(phaseWidth)).join(' ');
    const center = (title) => title.padStart(Math.floor((half.length + title.length) / 2)).padEnd(half.length);
    return {
        header: `${half}${DUAL_SEP}${half}`,
        titleCentered: `${center('REDIS REQ/S PER STEP')}${DUAL_SEP}${center('% SYDB VS REDIS')}`,
        width: half.length * 2 + DUAL_SEP.length
    };
}

// Redis req/s cells + % diff cells of one saved result ('-' when it is not a dual result)
function dualCells(c, record, phaseOrder, phaseWidth) {
    const redisCells = phaseOrder.map((name) => {
        const p = dualPhaseOf(record, name);
        if (!p || p.redisRequestsPerSecond === null || p.redisRequestsPerSecond === undefined) return '-'.padStart(phaseWidth);
        return `${p.redisFailed > 0 ? c.yellow : c.blue}${dualRpsText(p.redisRequestsPerSecond).padStart(phaseWidth)}${c.reset}`;
    }).join(' ');
    const diffCells = phaseOrder.map((name) => {
        const p = dualPhaseOf(record, name);
        const text = dualDiffText(p ? p.diffPercent : null);
        if (text === '-') return text.padStart(phaseWidth);
        return `${Number(p.diffPercent) >= 0 ? c.green : c.red}${text.padStart(phaseWidth)}${c.reset}`;
    }).join(' ');
    return `${redisCells}${DUAL_SEP}${diffCells}`;
}

// AVG / BEST of the Redis req/s and of the % diff over the listed results
function dualStatCells(c, records, phaseOrder, phaseWidth, pick) {
    const redisCells = phaseOrder.map((name) => {
        const values = records
            .map((record) => dualPhaseOf(record, name))
            .filter((p) => p && p.redisRequestsPerSecond !== null && p.redisRequestsPerSecond !== undefined)
            .map((p) => Number(p.redisRequestsPerSecond) || 0);
        if (values.length === 0) return '-'.padStart(phaseWidth);
        return `${c.bold}${dualRpsText(pick(values)).padStart(phaseWidth)}${c.reset}`;
    }).join(' ');
    const diffCells = phaseOrder.map((name) => {
        const values = records
            .map((record) => dualPhaseOf(record, name))
            .filter((p) => p && p.diffPercent !== null && p.diffPercent !== undefined)
            .map((p) => Number(p.diffPercent) || 0);
        if (values.length === 0) return '-'.padStart(phaseWidth);
        return `${c.bold}${dualDiffText(pick(values)).padStart(phaseWidth)}${c.reset}`;
    }).join(' ');
    return `${redisCells}${DUAL_SEP}${diffCells}`;
}

// Values of both servers and the % of difference of every --reqs step
function dualComparison(sydbReport, redisReport) {
    const sydbPhases = sydbReport.throughput ? sydbReport.throughput.phases : [];
    const redisPhases = redisReport.throughput ? redisReport.throughput.phases : [];
    const phases = [];
    for (const name of DUAL_PHASE_ORDER) {
        const s = sydbPhases.find((p) => p.phase === name);
        const r = redisPhases.find((p) => p.phase === name);
        if (!s && !r) continue;
        const sydbRps = s ? s.requestsPerSecond : null;
        const redisRps = r ? r.requestsPerSecond : null;
        phases.push({
            phase: name,
            sydbRequestsPerSecond: sydbRps,
            redisRequestsPerSecond: redisRps,
            sydbFailed: s ? s.failed : null,
            redisFailed: r ? r.failed : null,
            diffPercent: (sydbRps !== null && redisRps !== null && redisRps > 0)
                ? throughputRound(((sydbRps - redisRps) / redisRps) * 100, 2) : null,
            sydbAvgLatencyMs: s ? s.latencyMs.avg : null,
            redisAvgLatencyMs: r ? r.latencyMs.avg : null
        });
    }
    return {
        sydbType: sydbReport.run.serverType,
        sydbImplementation: sydbReport.run.serverImplementation,
        redisImplementation: redisReport.run.serverImplementation,
        formula: '(SyDB - Redis) / Redis * 100',
        phases
    };
}

// Fields of the saved "dual" record (the base record comes from the SyDB report, the totals cover both runs)
function dualRecordExtra(sydbReport, redisReport, comparison) {
    const rank = { PASS: 0, PASS_WITH_WARNINGS: 1, FAIL: 2 };
    const a = sydbReport.summary;
    const b = redisReport.summary;
    const verdict = (rank[a.verdict] === undefined ? 2 : rank[a.verdict]) >= (rank[b.verdict] === undefined ? 2 : rank[b.verdict])
        ? a.verdict : b.verdict;
    return {
        durationMs: sydbReport.run.durationMs + redisReport.run.durationMs,
        verdict,
        exitCode: Math.max(a.exitCode, b.exitCode),
        passed: a.passed + b.passed,
        failed: a.failed + b.failed,
        total: a.totalSteps + b.totalSteps,
        phases: comparison.phases.map((p) => ({
            phase: p.phase, requestsPerSecond: p.sydbRequestsPerSecond, failed: p.sydbFailed || 0
        })),
        dual: {
            ...comparison,
            redisServerType: redisReport.run.serverType,
            sydbDurationMs: sydbReport.run.durationMs,
            redisDurationMs: redisReport.run.durationMs
        }
    };
}

function dualComparisonLines(c, comparison) {
    const lines = [];
    lines.push(`${c.cyan}${c.bold}  DUAL RESULT - SyDB (${comparison.sydbType}) vs Redis${c.reset}`);
    lines.push(`${c.bold}  ${'PHASE'.padEnd(10)}${'SYDB req/s'.padStart(16)}${'REDIS req/s'.padStart(16)}${'DIFF %'.padStart(12)}${c.reset}`);
    for (const p of comparison.phases) {
        const text = dualDiffText(p.diffPercent);
        const color = text === '-' ? c.yellow : (p.diffPercent >= 0 ? c.green : c.red);
        lines.push(`  ${c.bold}${p.phase.padEnd(10)}${c.reset}${dualRpsText(p.sydbRequestsPerSecond).padStart(16)}` +
            `${dualRpsText(p.redisRequestsPerSecond).padStart(16)}${color}${c.bold}${text.padStart(12)}${c.reset}`);
    }
    lines.push(`${c.cyan}  DIFF % = (SyDB - Redis) / Redis x 100  (+ = SyDB processed more requests per second than Redis)${c.reset}`);
    return lines;
}

// ==================== SERVER TYPE (C or Node.js) ====================

function serverTypeLabel(type) {
    if (type === 'C') return 'C (native SyDB.c)';
    if (type === 'NODEJS') return 'Node.js (JS_SyDB.js)';
    if (type === 'REDIS') return 'Redis (data stored in redis-server)';
    return 'UNKNOWN (could not identify the server)';
}

function serverTypeOfRecord(record) {
    const direct = record && record.serverType;
    const nested = record && record.report && record.report.run && record.report.run.serverType;
    return String(direct || nested || 'UNKNOWN');
}

function serverTypeColor(c, type) {
    if (type === 'C') return c.magenta;
    if (type === 'NODEJS') return c.cyan;
    if (type === 'REDIS') return c.blue;
    return c.yellow;
}

function saveGlobalResult(opts, report, iteration, extra = null) {
    try {
        const dir = globalResultsDir();
        fs.mkdirSync(dir, { recursive: true });
        const type = resultTypeOf(opts);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const file = path.join(dir, `${stamp}_${type}_${String(iteration).padStart(4, '0')}.json`);
        const s = report.summary;
        const record = {
            type,
            iteration,
            savedAt: new Date().toISOString(),
            durationMs: report.run.durationMs,
            serverType: report.run.serverType || 'UNKNOWN',
            serverImplementation: report.run.serverImplementation || serverTypeLabel('UNKNOWN'),
            verdict: s.verdict,
            exitCode: s.exitCode,
            passed: s.passed,
            failed: s.failed,
            total: s.totalSteps,
            phases: report.throughput
                ? report.throughput.phases.map((p) => ({ phase: p.phase, requestsPerSecond: p.requestsPerSecond, failed: p.failed }))
                : null,
            report
        };
        if (extra) Object.assign(record, extra);
        fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
        return file;
    } catch (error) {
        return null;
    }
}

function listGlobalResults(typeFilter) {
    const dir = globalResultsDir();
    let names = [];
    try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
    } catch (error) {
        return [];
    }
    const records = [];
    for (const name of names) {
        try {
            const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
            if (typeFilter && record.type !== typeFilter) continue;
            record.file = path.join(dir, name);
            records.push(record);
        } catch (error) {
            // skip unreadable files
        }
    }
    return records.sort((a, b) => String(a.savedAt).localeCompare(String(b.savedAt)));
}

function viewGlobalResults(typeFilter, color) {
    const c = makePalette(color);
    const records = listGlobalResults(typeFilter);
    console.log(`${c.cyan}${c.bold}SyDB saved test results${typeFilter ? ` (type: ${typeFilter})` : ' (all types)'}${c.reset}`);
    console.log(`Directory: ${globalResultsDir()}`);
    if (records.length === 0) {
        console.log(`${c.yellow}No saved results found. Run a test with --long to create some.${c.reset}`);
        return;
    }
    console.log('');
    // One fixed-width line per result: every throughput step (BASELINE/INSERT/READ/MIXED) is its own column,
    // so --long runs never wrap onto a second line and results with only some steps stay aligned ('-' = not run).
    const PHASE_ORDER = ['BASELINE', 'INSERT', 'READ', 'MIXED'];
    const PHASE_WIDTH = 8;
    const SEP = ' │ ';
    const phaseOf = (record, name) => (record.phases ? record.phases.find((p) => p.phase === name) : undefined);
    const rpsText = (value) => throughputFormat(Math.round(Number(value) || 0));
    const formatDuration = (ms) => {
        const total = Number(ms) || 0;
        if (total < 1000) return `${total}ms`;
        const sec = total / 1000;
        if (sec < 60) return `${sec.toFixed(1)}s`;
        const minutes = Math.floor(sec / 60);
        if (minutes < 60) return `${minutes}m ${String(Math.floor(sec % 60)).padStart(2, '0')}s`;
        return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
    };

    const infoHeader = ['#'.padStart(4), 'DATE'.padEnd(16), 'TYPE'.padEnd(6), 'SERVER'.padEnd(7),
        'ITER'.padStart(4), 'VERDICT'.padEnd(8), 'TIME'.padStart(8)].join(' ');
    const phaseHeader = PHASE_ORDER.map((name) => name.padStart(PHASE_WIDTH)).join(' ');
    const resultHeader = ['PASSED'.padStart(9), 'FAILED'.padStart(6)].join(' ');
    const phaseTitle = 'REQ/S PER STEP';
    const phaseTitleCentered = phaseTitle.padStart(Math.floor((phaseHeader.length + phaseTitle.length) / 2)).padEnd(phaseHeader.length);

    const hasDual = records.some((record) => record.dual);
    const dualCols = dualColumnParts(PHASE_ORDER, PHASE_WIDTH);
    console.log(`${c.cyan}${' '.repeat(infoHeader.length)}${SEP}${phaseTitleCentered}${SEP}${' '.repeat(resultHeader.length)}${hasDual ? `${SEP}${dualCols.titleCentered}` : ''}${c.reset}`);
    console.log(`${c.bold}${infoHeader}${SEP}${phaseHeader}${SEP}${resultHeader}${hasDual ? `${SEP}${dualCols.header}` : ''}${c.reset}`);
    console.log(`${c.cyan}${'─'.repeat(infoHeader.length)}─┼─${'─'.repeat(phaseHeader.length)}─┼─${'─'.repeat(resultHeader.length)}${hasDual ? `─┼─${'─'.repeat(dualCols.width)}` : ''}${c.reset}`);

    records.forEach((record, index) => {
        const color2 = record.verdict === 'PASS' ? c.green : (record.verdict === 'PASS_WITH_WARNINGS' ? c.yellow : c.red);
        const verdictText = record.verdict === 'PASS_WITH_WARNINGS' ? 'WARNINGS' : String(record.verdict).replace(/_/g, ' ').slice(0, 8);
        const recordServerType = serverTypeOfRecord(record);
        const phaseCells = PHASE_ORDER.map((name) => {
            const p = phaseOf(record, name);
            if (!p) return '-'.padStart(PHASE_WIDTH);
            return `${p.failed > 0 ? c.yellow : c.green}${rpsText(p.requestsPerSecond).padStart(PHASE_WIDTH)}${c.reset}`;
        }).join(' ');
        const failedText = String(record.failed === undefined ? '-' : record.failed).padStart(6);
        console.log(
            String(index + 1).padStart(4) + ' ' +
            String(record.savedAt).replace('T', ' ').slice(0, 16).padEnd(16) + ' ' +
            String(record.type).padEnd(6) + ' ' +
            `${serverTypeColor(c, recordServerType)}${recordServerType.slice(0, 7).padEnd(7)}${c.reset}` + ' ' +
            String(record.iteration).padStart(4) + ' ' +
            `${color2}${verdictText.padEnd(8)}${c.reset}` + ' ' +
            formatDuration(record.durationMs).padStart(8) +
            SEP + phaseCells + SEP +
            `${record.passed}/${record.total}`.padStart(9) + ' ' +
            `${record.failed > 0 ? c.red : ''}${failedText}${record.failed > 0 ? c.reset : ''}` +
            (hasDual ? SEP + dualCells(c, record, PHASE_ORDER, PHASE_WIDTH) : '')
        );
    });

    // AVG / BEST of every throughput step over the listed results (only when at least one has throughput data)
    if (records.some((record) => record.phases)) {
        const statCells = (pick) => PHASE_ORDER.map((name) => {
            const values = records.map((record) => phaseOf(record, name)).filter(Boolean).map((p) => Number(p.requestsPerSecond) || 0);
            if (values.length === 0) return '-'.padStart(PHASE_WIDTH);
            return `${c.bold}${rpsText(pick(values)).padStart(PHASE_WIDTH)}${c.reset}`;
        }).join(' ');
        const blank = ' '.repeat(resultHeader.length);
        console.log(`${c.cyan}${'─'.repeat(infoHeader.length)}─┼─${'─'.repeat(phaseHeader.length)}─┼─${'─'.repeat(resultHeader.length)}${hasDual ? `─┼─${'─'.repeat(dualCols.width)}` : ''}${c.reset}`);
        console.log(`${c.bold}${'AVG'.padStart(infoHeader.length)}${c.reset}${SEP}` +
            `${statCells((values) => values.reduce((a, b) => a + b, 0) / values.length)}${SEP}${blank}` +
            (hasDual ? `${SEP}${dualStatCells(c, records, PHASE_ORDER, PHASE_WIDTH, (values) => values.reduce((a, b) => a + b, 0) / values.length)}` : ''));
        console.log(`${c.bold}${'BEST'.padStart(infoHeader.length)}${c.reset}${SEP}` +
            `${statCells((values) => Math.max(...values))}${SEP}${blank}` +
            (hasDual ? `${SEP}${dualStatCells(c, records, PHASE_ORDER, PHASE_WIDTH, (values) => Math.max(...values))}` : ''));
    }
    console.log(`${c.cyan}req/s = successful requests per second (rounded) | '-' = step not run in that result | ` +
        `${c.yellow}yellow${c.cyan} = some requests failed in that step${c.reset}`);
    if (hasDual) {
        console.log(`${c.cyan}dual results: REQ/S PER STEP = SyDB (C or NODEJS), ${c.blue}REDIS REQ/S PER STEP${c.cyan} = Redis, ` +
            `% SYDB VS REDIS = (SyDB - Redis) / Redis x 100 (${c.green}+ = SyDB faster${c.cyan}, ${c.red}- = Redis faster${c.cyan})${c.reset}`);
    }
    console.log(`\n${records.length} result(s). Types: ${RESULT_TYPES.join(', ')} (use --view=TYPE to filter)`);
    const serverCounts = {};
    for (const record of records) {
        const serverType = serverTypeOfRecord(record);
        serverCounts[serverType] = (serverCounts[serverType] || 0) + 1;
    }
    console.log(`Server types: ${Object.entries(serverCounts).map(([name, count]) =>
        `${serverTypeColor(c, name)}${name}${c.reset} x${count}`).join(', ')}  ` +
        '(C = native SyDB.c, NODEJS = JS_SyDB.js, UNKNOWN = not identified / saved by an older version)');
}

// ==================== INTERACTIVE RESULT VIEWER (--view on a terminal) ====================
// Same table and colors as viewGlobalResults, plus: frozen header (always visible while scrolling), pagination,
// a complete readline command prompt, a "clearall" command (with warning + confirmation) and a configurable
// auto refresh ("auto"). It always opens on a terminal, even with no saved results yet (empty table, waiting for
// results). Non-interactive output (pipes, redirects) keeps using viewGlobalResults.

function viewGlobalResultsInteractive(typeFilter, color) {
    return new Promise((resolve) => {
        const c = makePalette(color);
        const out = process.stdout;
        const PHASE_ORDER = ['BASELINE', 'INSERT', 'READ', 'MIXED'];
        const PHASE_WIDTH = 8;
        const SEP = ' │ ';
        const SORT_KEYS = ['date', 'type', 'server', 'iter', 'verdict', 'time', 'baseline', 'insert', 'read', 'mixed', 'passed', 'failed'];
        const SERVERS = ['C', 'NODEJS', 'REDIS', 'UNKNOWN'];
        const VERDICTS = ['PASS', 'WARNINGS', 'FAIL'];
        const COMMANDS = ['next', 'prev', 'first', 'last', 'goto', 'size', 'type', 'server', 'verdict', 'find', 'sort',
            'detail', 'refresh', 'auto', 'clearall', 'reset', 'help', 'quit'];
        const AUTO_MIN_SECONDS = 2;
        const AUTO_MAX_SECONDS = 3600;
        const AUTO_DEFAULT_SECONDS = 5;
        const AUTO_MIN_PAGE_ROWS = 10; // auto page size never goes below this: shorter terminals scroll inside the page
        const SCROLL_X_STEP = 8; // columns moved by one Left / Right key press

        const phaseOf = (record, name) => (record.phases ? record.phases.find((p) => p.phase === name) : undefined);
        const rpsText = (value) => throughputFormat(Math.round(Number(value) || 0));
        const verdictTextOf = (record) => (record.verdict === 'PASS_WITH_WARNINGS'
            ? 'WARNINGS' : String(record.verdict).replace(/_/g, ' ').slice(0, 8));
        const formatDuration = (ms) => {
            const total = Number(ms) || 0;
            if (total < 1000) return `${total}ms`;
            const sec = total / 1000;
            if (sec < 60) return `${sec.toFixed(1)}s`;
            const minutes = Math.floor(sec / 60);
            if (minutes < 60) return `${minutes}m ${String(Math.floor(sec % 60)).padStart(2, '0')}s`;
            return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
        };

        // ---------- table pieces (same layout and colors as viewGlobalResults) ----------
        const infoHeader = ['#'.padStart(4), 'DATE'.padEnd(16), 'TYPE'.padEnd(6), 'SERVER'.padEnd(7),
            'ITER'.padStart(4), 'VERDICT'.padEnd(8), 'TIME'.padStart(8)].join(' ');
        const phaseHeader = PHASE_ORDER.map((name) => name.padStart(PHASE_WIDTH)).join(' ');
        const resultHeader = ['PASSED'.padStart(9), 'FAILED'.padStart(6)].join(' ');
        const phaseTitle = 'REQ/S PER STEP';
        const phaseTitleCentered = phaseTitle.padStart(Math.floor((phaseHeader.length + phaseTitle.length) / 2)).padEnd(phaseHeader.length);
        const tableSeparator = `${c.cyan}${'─'.repeat(infoHeader.length)}─┼─${'─'.repeat(phaseHeader.length)}─┼─${'─'.repeat(resultHeader.length)}${c.reset}`;
        // Extra REDIS req/s + % diff blocks, shown only while at least one listed result is a dual result
        const dualCols = dualColumnParts(PHASE_ORDER, PHASE_WIDTH);
        const tableSeparatorDual = `${tableSeparator}${c.cyan}─┼─${'─'.repeat(dualCols.width)}${c.reset}`;
        const showDual = () => state.list.some((record) => record.dual);

        const rowLine = (record, index) => {
            const color2 = record.verdict === 'PASS' ? c.green : (record.verdict === 'PASS_WITH_WARNINGS' ? c.yellow : c.red);
            const verdictText = verdictTextOf(record);
            const recordServerType = serverTypeOfRecord(record);
            const phaseCells = PHASE_ORDER.map((name) => {
                const p = phaseOf(record, name);
                if (!p) return '-'.padStart(PHASE_WIDTH);
                return `${p.failed > 0 ? c.yellow : c.green}${rpsText(p.requestsPerSecond).padStart(PHASE_WIDTH)}${c.reset}`;
            }).join(' ');
            const failedText = String(record.failed === undefined ? '-' : record.failed).padStart(6);
            return (
                String(index + 1).padStart(4) + ' ' +
                String(record.savedAt).replace('T', ' ').slice(0, 16).padEnd(16) + ' ' +
                String(record.type).padEnd(6) + ' ' +
                `${serverTypeColor(c, recordServerType)}${recordServerType.slice(0, 7).padEnd(7)}${c.reset}` + ' ' +
                String(record.iteration).padStart(4) + ' ' +
                `${color2}${verdictText.padEnd(8)}${c.reset}` + ' ' +
                formatDuration(record.durationMs).padStart(8) +
                SEP + phaseCells + SEP +
                `${record.passed}/${record.total}`.padStart(9) + ' ' +
                `${record.failed > 0 ? c.red : ''}${failedText}${record.failed > 0 ? c.reset : ''}` +
                (showDual() ? SEP + dualCells(c, record, PHASE_ORDER, PHASE_WIDTH) : '')
            );
        };

        const statLines = (records) => {
            const statCells = (pick) => PHASE_ORDER.map((name) => {
                const values = records.map((record) => phaseOf(record, name)).filter(Boolean).map((p) => Number(p.requestsPerSecond) || 0);
                if (values.length === 0) return '-'.padStart(PHASE_WIDTH);
                return `${c.bold}${rpsText(pick(values)).padStart(PHASE_WIDTH)}${c.reset}`;
            }).join(' ');
            const blank = ' '.repeat(resultHeader.length);
            const withDual = records.some((record) => record.dual);
            const dualTail = (pick) => (withDual ? `${SEP}${dualStatCells(c, records, PHASE_ORDER, PHASE_WIDTH, pick)}` : '');
            return [
                withDual ? tableSeparatorDual : tableSeparator,
                `${c.bold}${'AVG'.padStart(infoHeader.length)}${c.reset}${SEP}` +
                    `${statCells((values) => values.reduce((a, b) => a + b, 0) / values.length)}${SEP}${blank}` +
                    dualTail((values) => values.reduce((a, b) => a + b, 0) / values.length),
                `${c.bold}${'BEST'.padStart(infoHeader.length)}${c.reset}${SEP}` +
                    `${statCells((values) => Math.max(...values))}${SEP}${blank}` +
                    dualTail((values) => Math.max(...values))
            ];
        };

        // Truncates a line to the terminal width without cutting ANSI color sequences
        const fit = (text, width) => {
            let visible = 0;
            let result = '';
            let i = 0;
            while (i < text.length) {
                if (text[i] === '\x1b') {
                    const match = /^\x1b\[[0-9;]*m/.exec(text.slice(i, i + 24));
                    if (match) {
                        result += match[0];
                        i += match[0].length;
                        continue;
                    }
                }
                if (visible >= width) return result + c.reset;
                result += text[i];
                visible++;
                i++;
            }
            return result;
        };

        // Visible width of a text (ANSI color sequences do not count)
        const vis = (text) => text.replace(/\x1b\[[0-9;]*m/g, '').length;

        // Drops the first `from` visible columns of a line, keeping its ANSI color sequences
        const fitX = (text, from) => {
            let visible = 0;
            let result = '';
            let i = 0;
            while (i < text.length) {
                if (text[i] === '\x1b') {
                    const match = /^\x1b\[[0-9;]*m/.exec(text.slice(i, i + 24));
                    if (match) {
                        result += match[0];
                        i += match[0].length;
                        continue;
                    }
                }
                if (visible >= from) result += text[i];
                visible++;
                i++;
            }
            return result;
        };

        // ---------- state ----------
        const rpsValue = (name) => (record) => {
            const p = phaseOf(record, name);
            return p ? (Number(p.requestsPerSecond) || 0) : -1;
        };
        const SORT_VALUE = {
            date: (r) => String(r.savedAt),
            type: (r) => String(r.type),
            server: (r) => serverTypeOfRecord(r),
            iter: (r) => Number(r.iteration) || 0,
            verdict: (r) => verdictTextOf(r),
            time: (r) => Number(r.durationMs) || 0,
            baseline: rpsValue('BASELINE'),
            insert: rpsValue('INSERT'),
            read: rpsValue('READ'),
            mixed: rpsValue('MIXED'),
            passed: (r) => Number(r.passed) || 0,
            failed: (r) => Number(r.failed) || 0
        };

        const state = {
            all: [],
            list: [],
            type: typeFilter || null,
            server: null,
            verdict: null,
            search: '',
            sortKey: 'date',
            sortDir: 'asc',
            page: 0,
            pageSize: 0, // 0 = fit the terminal
            lastPageSize: 0,
            offset: 0,
            scroll: 0,
            xoffset: 0, // horizontal scroll (columns) of the table
            scrollX: 0, // horizontal scroll (columns) of the detail / help overlay
            toEnd: true,
            overlay: null,
            message: '',
            auto: 0, // auto refresh interval in seconds, 0 = disabled
            autoLast: AUTO_DEFAULT_SECONDS,
            autoTimer: null
        };
        let closed = false;
        let rl = null;

        const load = () => {
            state.all = listGlobalResults(null);
        };

        const apply = () => {
            const needle = state.search.toLowerCase();
            const list = state.all.filter((record) => {
                if (state.type && record.type !== state.type) return false;
                if (state.server && serverTypeOfRecord(record).toUpperCase() !== state.server) return false;
                if (state.verdict && verdictTextOf(record).toUpperCase() !== state.verdict) return false;
                if (needle) {
                    const haystack = [record.savedAt, record.type, serverTypeOfRecord(record), verdictTextOf(record)].join(' ').toLowerCase();
                    if (!haystack.includes(needle)) return false;
                }
                return true;
            });
            const value = SORT_VALUE[state.sortKey];
            const sign = state.sortDir === 'desc' ? -1 : 1;
            list.sort((a, b) => {
                const x = value(a);
                const y = value(b);
                return (x < y ? -1 : (x > y ? 1 : 0)) * sign;
            });
            state.list = list;
        };

        // Text shown when the table has no rows: either nothing saved yet, or everything is filtered out
        const emptyText = () => (state.all.length === 0
            ? 'No saved results yet - waiting for results (auto S = refresh automatically, r = reload, run a test with --long)'
            : 'No results match the current filters (use "reset" to clear them)');

        const refilter = () => {
            apply();
            state.toEnd = true;
            state.offset = 0;
            if (state.list.length === 0) state.message = emptyText();
        };

        // ---------- layout ----------
        const layout = () => {
            const rows = Math.max(6, out.rows || 24);
            const cols = Math.max(1, out.columns || 80);
            const statsHeight = (state.list.some((r) => r.phases) && rows - 5 - 3 - 2 - 1 >= 3) ? 3 : 0;
            const listVh = Math.max(1, rows - 5 - statsHeight - 2 - 1);
            const overlayVh = Math.max(1, rows - 2 - 2 - 1);
            return {
                rows,
                cols,
                statsHeight,
                vh: state.overlay ? overlayVh : listVh,
                pageSize: state.pageSize > 0 ? state.pageSize : Math.max(listVh, AUTO_MIN_PAGE_ROWS)
            };
        };

        const pagesFor = (pageSize) => Math.max(1, Math.ceil(state.list.length / pageSize));

        // ---------- detail / help / confirmation overlays ----------
        const detailLines = (record, index) => {
            const serverType = serverTypeOfRecord(record);
            const verdictColor = record.verdict === 'PASS' ? c.green : (record.verdict === 'PASS_WITH_WARNINGS' ? c.yellow : c.red);
            const lines = [
                `${c.bold}Result #${index + 1}${c.reset}`,
                `  Date:      ${record.savedAt}`,
                `  Type:      ${record.type}   (iteration ${record.iteration})`,
                `  Server:    ${serverTypeColor(c, serverType)}${serverType}${c.reset}` +
                    `${record.serverImplementation ? ` - ${record.serverImplementation}` : ''}`,
                `  Verdict:   ${verdictColor}${verdictTextOf(record)}${c.reset}`,
                `  Duration:  ${formatDuration(record.durationMs)}`,
                `  Steps:     ${record.passed}/${record.total} passed, ${record.failed} failed`,
                `  File:      ${record.file || '-'}`
            ];

            const throughput = record.report && record.report.throughput && Array.isArray(record.report.throughput.phases)
                ? record.report.throughput.phases : (record.phases || null);
            if (throughput && throughput.length > 0) {
                lines.push('');
                lines.push(`${c.bold}Throughput${c.reset}`);
                for (const p of throughput) {
                    const latency = p.latencyMs
                        ? `  avg ${p.latencyMs.avg} ms  p95 ${p.latencyMs.p95} ms  p99 ${p.latencyMs.p99} ms` : '';
                    lines.push(`  ${String(p.phase).padEnd(9)} ${throughputFormat(p.requestsPerSecond).padStart(12)} req/s` +
                        `  failed ${throughputFormat(p.failed || 0)}${latency}`);
                }
            }

            const dualInfo = record.dual;
            if (dualInfo && Array.isArray(dualInfo.phases) && dualInfo.phases.length > 0) {
                lines.push('');
                lines.push(`${c.bold}SyDB (${dualInfo.sydbType}) vs Redis - % difference (+ = SyDB faster)${c.reset}`);
                for (const p of dualInfo.phases) {
                    lines.push(`  ${String(p.phase).padEnd(9)} SyDB ${dualRpsText(p.sydbRequestsPerSecond).padStart(12)} req/s` +
                        `  Redis ${dualRpsText(p.redisRequestsPerSecond).padStart(12)} req/s` +
                        `  diff ${dualDiffText(p.diffPercent)}`);
                }
            }

            const levels = record.report && record.report.summary && Array.isArray(record.report.summary.levels)
                ? record.report.summary.levels : null;
            if (levels && levels.length > 0) {
                lines.push('');
                lines.push(`${c.bold}Levels${c.reset}`);
                for (const level of levels) {
                    lines.push(`  Level ${level.level} ${String(level.name).padEnd(14)} ${level.passed}/${level.total} passed, ` +
                        `${level.failed} failed, ${level.warned} warn, ${level.skipped} skip (${formatDuration(level.durationMs)})`);
                }
            }
            return lines;
        };

        const confirmLines = (records) => {
            const counts = {};
            for (const record of records) counts[record.type] = (counts[record.type] || 0) + 1;
            const byType = Object.entries(counts).map(([name, count]) => `${name} x${count}`).join(', ');
            return [
                `${c.red}${c.bold}WARNING - THIS ACTION CANNOT BE UNDONE${c.reset}`,
                '',
                `  This will permanently DELETE ${c.bold}${records.length}${c.reset} saved result file(s) from:`,
                `  ${globalResultsDir()}`,
                '',
                `  By type: ${byType}`,
                '  Filters do not matter: ALL saved results are removed, not only the rows currently visible.',
                '',
                `${c.yellow}  Type ${c.bold}yes${c.reset}${c.yellow} and press Enter to confirm. Anything else (or just Enter) cancels.${c.reset}`
            ];
        };

        const HELP_LINES = [
            `${c.bold}Navigation${c.reset}`,
            '  n / next / Enter       next page                p / prev      previous page',
            '  f / first              first page               l / last      last page',
            '  g N / goto N           go to page N             PgUp / PgDn   previous / next page',
            '  Up / Down              scroll one row (flips to the previous / next page at the edges)',
            '  Left / Right           scroll the table sideways to see hidden columns (when the prompt is empty)',
            '',
            `${c.bold}Page size${c.reset}`,
            '  size N                 show N rows per page (rows beyond the screen scroll under the frozen header)',
            `  size auto              fit the page to the terminal height (default, at least ${AUTO_MIN_PAGE_ROWS} rows: on a shorter terminal Up/Down scroll inside the page)`,
            '',
            `${c.bold}Filters (combine freely)${c.reset}`,
            '  type TYPE              reqs, level1, level2, level3, all, dual   ("type any" clears)',
            '  server NAME            c, nodejs, redis, unknown           ("server any" clears)',
            '  verdict NAME           pass, warnings, fail                ("verdict any" clears)',
            '  find TEXT              text found in date / type / server / verdict ("find" clears)',
            '  reset                  clear every filter and the sort',
            '',
            `${c.bold}Sorting${c.reset}`,
            '  sort KEY [asc|desc]    KEY: date type server iter verdict time baseline insert read mixed passed failed',
            '',
            `${c.bold}Auto refresh${c.reset}`,
            `  auto SECONDS           reload the results every SECONDS (${AUTO_MIN_SECONDS}-${AUTO_MAX_SECONDS}); follows new results when you are on the last page`,
            `  auto off               disable auto refresh (it is ON by default, every ${AUTO_DEFAULT_SECONDS}s)`,
            '  auto on                enable it again with the last interval used',
            '  auto                   show the current auto refresh status',
            '',
            `${c.bold}Clear all${c.reset}`,
            '  clearall               permanently delete ALL saved results (asks for confirmation: type yes)',
            '',
            `${c.bold}Other${c.reset}`,
            '  d N / detail N         full detail of result number N (Enter or "b" to go back)',
            '  r / refresh            reload the results from disk now',
            '  h / help / ?           this help',
            '  q / quit / exit        leave the viewer (also Ctrl+C / Ctrl+D). Tab completes commands.'
        ];

        // ---------- rendering (header and footer are repainted at fixed rows: they never scroll away) ----------
        const render = () => {
            if (closed) return;
            const L = layout();
            const { rows, cols, pageSize } = L;

            if (state.lastPageSize && state.lastPageSize !== pageSize && !state.toEnd) {
                const top = state.page * state.lastPageSize + state.offset;
                state.page = Math.floor(top / pageSize);
                state.offset = top % pageSize;
            }
            state.lastPageSize = pageSize;

            const pages = pagesFor(pageSize);
            if (state.toEnd) {
                state.page = pages - 1;
                state.offset = 0;
                state.toEnd = false;
            }
            state.page = Math.min(Math.max(state.page, 0), pages - 1);
            const start = state.page * pageSize;
            const pageRows = state.list.slice(start, start + pageSize);
            state.offset = Math.min(Math.max(state.offset, 0), Math.max(0, pageRows.length - L.vh));

            let head;
            let body;
            let foot;
            let xShift = 0;
            let contentWidth = 0;
            let headShift = [];
            let footShift = 0;
            const messageText = state.message ? ` ${c.yellow}${state.message}${c.reset}` : '';

            if (state.overlay) {
                const overlay = state.overlay;
                const lines = overlay.lines;
                const titleColor = overlay.color || c.cyan;
                state.scroll = Math.min(Math.max(state.scroll, 0), Math.max(0, lines.length - L.vh));
                head = [`${titleColor}${c.bold}${overlay.title}${c.reset}`, `${titleColor}${'─'.repeat(cols)}${c.reset}`];
                body = lines.slice(state.scroll, state.scroll + L.vh);
                contentWidth = Math.max(0, ...lines.map(vis));
                state.scrollX = Math.min(Math.max(state.scrollX, 0), Math.max(0, contentWidth - cols));
                xShift = state.scrollX;
                const last = Math.min(lines.length, state.scroll + L.vh);
                foot = [
                    `${c.cyan}Lines ${lines.length === 0 ? 0 : state.scroll + 1}-${last} of ${lines.length}${c.reset}${messageText}`,
                    `${c.cyan}${overlay.footer || 'Enter / b = back | q = quit | Up/Down/PgUp/PgDn = scroll'}${c.reset}`
                ];
            } else {
                const typeText = state.type ? ` (type: ${state.type})` : ' (all types)';
                const dualOn = showDual();
                head = [
                    `${c.cyan}${c.bold}SyDB saved test results${typeText}${c.reset}`,
                    `Directory: ${globalResultsDir()}`,
                    `${c.cyan}${' '.repeat(infoHeader.length)}${SEP}${phaseTitleCentered}${SEP}${' '.repeat(resultHeader.length)}${dualOn ? `${SEP}${dualCols.titleCentered}` : ''}${c.reset}`,
                    `${c.bold}${infoHeader}${SEP}${phaseHeader}${SEP}${resultHeader}${dualOn ? `${SEP}${dualCols.header}` : ''}${c.reset}`,
                    dualOn ? tableSeparatorDual : tableSeparator
                ];
                contentWidth = vis(head[3]);
                state.xoffset = Math.min(Math.max(state.xoffset, 0), Math.max(0, contentWidth - cols));
                xShift = state.xoffset;
                headShift = [2, 3, 4];
                body = pageRows.map((record, i) => rowLine(record, start + i)).slice(state.offset, state.offset + L.vh);
                if (state.list.length === 0) body = [`${c.yellow}  ${emptyText()}${c.reset}`];

                const filters = [];
                if (state.type) filters.push(`type=${state.type}`);
                if (state.server) filters.push(`server=${state.server}`);
                if (state.verdict) filters.push(`verdict=${state.verdict}`);
                if (state.search) filters.push(`find="${state.search}"`);
                const total = state.list.length;
                const from = total === 0 ? 0 : start + 1;
                const to = start + pageRows.length;
                const stats = L.statsHeight > 0 ? statLines(state.list) : [];
                footShift = stats.length;
                foot = stats.concat([
                    `${c.cyan}Page ${state.page + 1}/${pages} | ${from}-${to} of ${total}` +
                        `${total !== state.all.length ? ` (${state.all.length} saved)` : ''} | sort: ${state.sortKey} ${state.sortDir}` +
                        `${filters.length ? ` | ${filters.join(' ')}` : ''}` +
                        ` | auto: ${state.auto > 0 ? `${state.auto}s` : 'off'}` +
                        `${pageRows.length > L.vh ? ` | rows ${state.offset + 1}-${Math.min(pageRows.length, state.offset + L.vh)} of page` : ''}` +
                        `${contentWidth > cols ? ` | cols ${state.xoffset + 1}-${Math.min(contentWidth, state.xoffset + cols)} of ${contentWidth} (Left/Right)` : ''}${c.reset}${messageText}`,
                    `${c.cyan}n/p/f/l/g N | size N | type server verdict find sort | d N | r reload | auto S|off | clearall | h help | q quit${c.reset}`
                ]);
            }

            if (xShift > 0) {
                head = head.map((line, i) => (headShift.includes(i) ? fitX(line, xShift) : line));
                body = body.map((line) => fitX(line, xShift));
                foot = foot.map((line, i) => (i < footShift ? fitX(line, xShift) : line));
            }
            while (body.length < L.vh) body.push('');
            const screen = head.concat(body, foot).slice(0, rows - 1);
            let buffer = '';
            screen.forEach((line, i) => {
                buffer += `\x1b[${i + 1};1H\x1b[2K${fit(line, cols)}`;
            });
            buffer += `\x1b[${rows};1H\x1b[2K`;
            out.write(buffer);
            rl.prompt(true);
        };

        // ---------- navigation helpers ----------
        const gotoPage = (page) => {
            const pages = pagesFor(layout().pageSize);
            state.page = Math.min(Math.max(page, 0), pages - 1);
            state.offset = 0;
        };

        const stepList = (direction) => {
            const L = layout();
            const pages = pagesFor(L.pageSize);
            const count = Math.min(L.pageSize, state.list.length - state.page * L.pageSize);
            const maxOffset = Math.max(0, count - L.vh);
            if (direction > 0) {
                if (state.offset < maxOffset) state.offset++;
                else if (state.page < pages - 1) {
                    state.page++;
                    state.offset = 0;
                }
            } else if (state.offset > 0) {
                state.offset--;
            } else if (state.page > 0) {
                state.page--;
                state.offset = Math.max(0, L.pageSize - L.vh);
            }
        };

        const closeOverlay = () => {
            state.overlay = null;
            state.scroll = 0;
            state.scrollX = 0;
        };

        // ---------- auto refresh ----------
        const setAuto = (seconds) => {
            if (state.autoTimer) {
                clearInterval(state.autoTimer);
                state.autoTimer = null;
            }
            state.auto = seconds;
            if (seconds > 0) state.autoTimer = setInterval(autoTick, seconds * 1000);
        };

        // Reloads the results from disk; repaints only when the set of saved files changed
        function autoTick() {
            if (closed || state.overlay) return;
            const signature = () => state.all.map((record) => record.file).join('|');
            const before = signature();
            const beforeCount = state.all.length;
            const wasLastPage = state.page >= pagesFor(layout().pageSize) - 1;
            load();
            if (signature() === before) return;
            apply();
            const delta = state.all.length - beforeCount;
            if (wasLastPage && delta > 0) state.toEnd = true;
            state.message = `Auto refresh: ${state.all.length} saved result(s) (${delta >= 0 ? '+' : ''}${delta})`;
            render();
        }

        // ---------- clear all (after the confirmation screen) ----------
        const clearFiles = (files) => {
            let removed = 0;
            let failed = 0;
            for (const file of files) {
                try {
                    fs.unlinkSync(file);
                    removed++;
                } catch (error) {
                    if (error && error.code === 'ENOENT') removed++;
                    else failed++;
                }
            }
            load();
            refilter();
            state.message = `Cleared ${removed} saved result(s)${failed > 0 ? `, ${failed} could not be deleted` : ''}`;
        };

        // ---------- command interpreter ----------
        const run = (line) => {
            const text = String(line).trim();
            const parts = text.split(/\s+/);
            const cmd = (parts[0] || '').toLowerCase();
            const arg = parts.slice(1).join(' ');
            state.message = '';
            const L = layout();
            const pages = pagesFor(L.pageSize);

            // Clear-all confirmation: only the exact answer "yes" deletes, anything else cancels
            if (state.overlay && state.overlay.confirm) {
                const files = state.overlay.files;
                closeOverlay();
                if (text.toLowerCase() === 'yes') clearFiles(files);
                else state.message = 'Clear all cancelled - nothing was deleted';
                return;
            }

            if (state.overlay) {
                if (cmd === '' || cmd === 'b' || cmd === 'back') {
                    closeOverlay();
                    return;
                }
                if (!['q', 'quit', 'exit', 'h', 'help', '?', 'd', 'detail'].includes(cmd)) closeOverlay();
            }

            switch (cmd) {
                case '':
                case 'n':
                case 'next':
                    if (state.page >= pages - 1) state.message = 'Already on the last page';
                    else gotoPage(state.page + 1);
                    break;
                case 'p':
                case 'prev':
                case 'previous':
                    if (state.page <= 0) state.message = 'Already on the first page';
                    else gotoPage(state.page - 1);
                    break;
                case 'f':
                case 'first':
                    gotoPage(0);
                    break;
                case 'l':
                case 'last':
                    state.toEnd = true;
                    break;
                case 'g':
                case 'goto':
                case 'page': {
                    const number = parseInt(arg, 10);
                    if (!Number.isInteger(number) || number < 1 || number > pages) state.message = `Usage: goto N (1-${pages})`;
                    else gotoPage(number - 1);
                    break;
                }
                case 's':
                case 'size': {
                    const value = arg.toLowerCase();
                    if (value === '') {
                        state.message = `Page size: ${L.pageSize}${state.pageSize === 0 ? ' (auto)' : ''}. Usage: size N | size auto`;
                    } else if (value === 'auto') {
                        state.pageSize = 0;
                    } else {
                        const number = parseInt(value, 10);
                        if (!Number.isInteger(number) || number < 1 || number > 500) state.message = 'Usage: size N (1-500) | size auto';
                        else state.pageSize = number;
                    }
                    break;
                }
                case 'type': {
                    const value = arg.toLowerCase();
                    if (value === '' || value === 'any' || value === 'none') {
                        state.type = null;
                        refilter();
                    } else if (RESULT_TYPES.includes(value)) {
                        state.type = value;
                        refilter();
                    } else {
                        state.message = `Usage: type ${RESULT_TYPES.join('|')}|any`;
                    }
                    break;
                }
                case 'server': {
                    const value = arg.toUpperCase();
                    if (value === '' || value === 'ANY' || value === 'NONE') {
                        state.server = null;
                        refilter();
                    } else if (SERVERS.includes(value)) {
                        state.server = value;
                        refilter();
                    } else {
                        state.message = `Usage: server ${SERVERS.join('|').toLowerCase()}|any`;
                    }
                    break;
                }
                case 'verdict': {
                    let value = arg.toUpperCase();
                    if (value.startsWith('WARN')) value = 'WARNINGS';
                    if (value === '' || value === 'ANY' || value === 'NONE') {
                        state.verdict = null;
                        refilter();
                    } else if (VERDICTS.includes(value)) {
                        state.verdict = value;
                        refilter();
                    } else {
                        state.message = `Usage: verdict ${VERDICTS.join('|').toLowerCase()}|any`;
                    }
                    break;
                }
                case 'find':
                case 'search':
                case 'grep':
                    state.search = arg;
                    refilter();
                    break;
                case 'sort': {
                    const key = (parts[1] || '').toLowerCase();
                    if (!SORT_KEYS.includes(key)) {
                        state.message = `Usage: sort KEY [asc|desc]  KEY: ${SORT_KEYS.join(' ')}`;
                        break;
                    }
                    const direction = (parts[2] || (['date', 'type', 'server', 'verdict'].includes(key) ? 'asc' : 'desc')).toLowerCase();
                    if (direction !== 'asc' && direction !== 'desc') {
                        state.message = 'Usage: sort KEY [asc|desc]';
                        break;
                    }
                    state.sortKey = key;
                    state.sortDir = direction;
                    apply();
                    gotoPage(0);
                    break;
                }
                case 'reset':
                case 'clear':
                    state.type = null;
                    state.server = null;
                    state.verdict = null;
                    state.search = '';
                    state.sortKey = 'date';
                    state.sortDir = 'asc';
                    refilter();
                    break;
                case 'clearall':
                case 'deleteall': {
                    load();
                    if (state.all.length === 0) {
                        apply();
                        state.message = 'There are no saved results to clear';
                    } else {
                        state.overlay = {
                            title: 'CLEAR ALL SAVED RESULTS',
                            color: c.red,
                            footer: 'Type yes + Enter to DELETE everything | anything else cancels',
                            confirm: true,
                            files: state.all.map((record) => record.file),
                            lines: confirmLines(state.all)
                        };
                        state.scroll = 0;
                    }
                    break;
                }
                case 'auto':
                case 'watch': {
                    const value = arg.toLowerCase();
                    if (value === '') {
                        state.message = state.auto > 0
                            ? `Auto refresh is ON: every ${state.auto}s. Usage: auto SECONDS | auto off`
                            : `Auto refresh is OFF. Usage: auto SECONDS (${AUTO_MIN_SECONDS}-${AUTO_MAX_SECONDS}) | auto on`;
                    } else if (value === 'off' || value === '0' || value === 'stop' || value === 'disable') {
                        setAuto(0);
                        state.message = 'Auto refresh disabled';
                    } else if (value === 'on' || value === 'enable') {
                        setAuto(state.autoLast);
                        state.message = `Auto refresh enabled: every ${state.autoLast}s`;
                    } else {
                        const seconds = Number(value.replace(/s$/, ''));
                        if (!Number.isInteger(seconds) || seconds < AUTO_MIN_SECONDS || seconds > AUTO_MAX_SECONDS) {
                            state.message = `Usage: auto SECONDS (${AUTO_MIN_SECONDS}-${AUTO_MAX_SECONDS}) | auto on | auto off`;
                        } else {
                            state.autoLast = seconds;
                            setAuto(seconds);
                            state.message = `Auto refresh enabled: every ${seconds}s`;
                        }
                    }
                    break;
                }
                case 'd':
                case 'detail': {
                    const number = parseInt(arg, 10);
                    if (!Number.isInteger(number) || number < 1 || number > state.list.length) {
                        state.message = `Usage: detail N (1-${state.list.length})`;
                    } else {
                        state.overlay = { title: `RESULT #${number} DETAIL`, lines: detailLines(state.list[number - 1], number - 1) };
                        state.scroll = 0;
                    }
                    break;
                }
                case 'r':
                case 'refresh':
                    load();
                    refilter();
                    if (state.list.length > 0) state.message = `Reloaded: ${state.all.length} saved result(s)`;
                    break;
                case 'h':
                case 'help':
                case '?':
                    state.overlay = { title: 'HELP - SyDB results viewer', lines: HELP_LINES };
                    state.scroll = 0;
                    break;
                case 'q':
                case 'quit':
                case 'exit':
                    rl.close();
                    break;
                default:
                    state.message = `Unknown command: ${cmd} (type h for help)`;
            }
        };

        const completer = (line) => {
            const parts = line.split(/\s+/);
            if (parts.length <= 1) {
                const hits = COMMANDS.filter((name) => name.startsWith(line.toLowerCase()));
                return [hits.length > 0 ? hits : COMMANDS, line];
            }
            const options = {
                type: [...RESULT_TYPES, 'any'],
                server: [...SERVERS.map((name) => name.toLowerCase()), 'any'],
                verdict: [...VERDICTS.map((name) => name.toLowerCase()), 'any'],
                sort: [...SORT_KEYS, 'asc', 'desc'],
                size: ['auto'],
                auto: ['on', 'off']
            }[parts[0].toLowerCase()];
            const partial = parts[parts.length - 1];
            if (!options) return [[], partial];
            return [options.filter((name) => name.startsWith(partial.toLowerCase())), partial];
        };

        const onKey = (str, key) => {
            if (closed || !key) return;
            const L = layout();
            if (key.name === 'pagedown') {
                if (state.overlay) state.scroll += L.vh;
                else gotoPage(state.page + 1);
            } else if (key.name === 'pageup') {
                if (state.overlay) state.scroll -= L.vh;
                else gotoPage(state.page - 1);
            } else if (key.name === 'down') {
                if (state.overlay) state.scroll++;
                else stepList(1);
            } else if (key.name === 'up') {
                if (state.overlay) state.scroll--;
                else stepList(-1);
            } else if (key.name === 'left' || key.name === 'right') {
                // while a command is being typed, Left / Right keep moving the text cursor
                if (rl && rl.line) return;
                const delta = key.name === 'right' ? SCROLL_X_STEP : -SCROLL_X_STEP;
                if (state.overlay) state.scrollX += delta;
                else state.xoffset += delta;
            } else {
                return;
            }
            state.message = '';
            render();
        };

        const finish = () => {
            if (closed) return;
            closed = true;
            setAuto(0);
            out.removeListener('resize', render);
            process.stdin.removeListener('keypress', onKey);
            out.write('\x1b[?1049l');
            resolve();
        };

        // ---------- start ----------
        load();
        apply();
        out.write('\x1b[?1049h');
        rl = readline.createInterface({
            input: process.stdin,
            output: out,
            terminal: true,
            historySize: 0,
            completer,
            prompt: `${c.cyan}view>${c.reset} `
        });
        rl.on('line', (line) => {
            run(line);
            if (!closed) render();
        });
        rl.on('SIGINT', () => rl.close());
        rl.on('close', finish);
        process.stdin.on('keypress', onKey);
        out.on('resize', render);
        setAuto(state.autoLast);
        render();
    });
}

const TEST_DB_PREFIXES = [
    'testdb', 'testdb2', 'testcolldb', 'testinstdb', 'smoke_test', 'durability_test', 'http_durability',
    'concurrency_test', 'http_conc', 'query_test', 'http_query', 'enforce_test', 'http_enforce',
    'perf_test', 'http_perf', 'integrity_test', 'edge_test', 'recovery_test', 'stress_test',
    'corrupt_test', 'mixed_test', 'consistency_test', 'long_test', 'fault_test', 'chaos_test',
    'boundary_test', 'security_test', 'error_test', 'command_test', 'large_test', 'throughput_test'
];
const TEST_DB_REGEX = new RegExp(`^(${TEST_DB_PREFIXES.join('|')})_`);

const {
    SMOKE, DURABILITY, CONCURRENCY, QUERY, SCHEMA, SECURITY, PERFORMANCE, INTEGRITY, EDGE, RECOVERY
} = CATEGORY;

// ==================== SMALL UTILITIES ====================

function makePalette(enabled) {
    const code = (value) => (enabled ? value : '');
    return {
        red: code('\x1b[1;31m'),
        green: code('\x1b[1;32m'),
        yellow: code('\x1b[1;33m'),
        blue: code('\x1b[1;34m'),
        magenta: code('\x1b[1;35m'),
        cyan: code('\x1b[1;36m'),
        reset: code('\x1b[0m'),
        bold: code('\x1b[1m')
    };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch (error) {
        return null;
    }
}

function short(text, limit = 200) {
    const value = String(text === undefined || text === null ? '' : text);
    return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function F(name, type, required = false, indexed = false) {
    return { name, type, required, indexed };
}

const pass = (details = '', extra = {}) => ({ status: 'pass', details, ...extra });
const fail = (details = '', extra = {}) => ({ status: 'fail', details, ...extra });
const warn = (details = '', extra = {}) => ({ status: 'warn', details, ...extra });
const skip = (details = '', extra = {}) => ({ status: 'skip', details, ...extra });

function summarizeSteps(steps) {
    const summary = { total: steps.length, passed: 0, failed: 0, warned: 0, skipped: 0, criticalFailures: 0 };
    for (const step of steps) {
        if (step.status === 'pass') {
            summary.passed++;
        } else if (step.status === 'fail') {
            summary.failed++;
            if (step.critical) summary.criticalFailures++;
        } else if (step.status === 'warn') {
            summary.warned++;
        } else {
            summary.skipped++;
        }
    }
    return summary;
}

function computeVerdict(summary) {
    const executed = summary.total - summary.skipped;
    const ratio = executed > 0 ? summary.passed / executed : 0;
    let verdict = 'FAIL';
    if (summary.criticalFailures === 0 && ratio >= 0.9) {
        verdict = 'PASS';
    } else if (summary.criticalFailures === 0 && ratio >= 0.7) {
        verdict = 'PASS_WITH_WARNINGS';
    }
    return {
        verdict,
        passRate: Math.round(ratio * 1000) / 10,
        exitCode: (summary.criticalFailures === 0 && ratio >= 0.7) ? 0 : 1
    };
}

async function runWorkers(workerCount, operationsPerWorker, operation) {
    const tasks = [];
    for (let worker = 0; worker < workerCount; worker++) {
        tasks.push((async () => {
            let success = 0;
            const started = Date.now();
            for (let i = 0; i < operationsPerWorker; i++) {
                try {
                    if (await operation(worker, i)) success++;
                } catch (error) {
                    // counted as failure
                }
            }
            return { worker, operations: operationsPerWorker, success, totalTimeMs: Date.now() - started };
        })());
    }
    return Promise.all(tasks);
}

async function insertWorkload(t, database, collection, workers, operationsPerWorker, label) {
    const started = Date.now();
    const results = await runWorkers(workers, operationsPerWorker, async (worker, i) => {
        const result = await t.insert(database, collection, { name: `${label}${worker}_${i}`, age: 20 + (i % 50) });
        return result.ok;
    });
    const totalSuccess = results.reduce((sum, item) => sum + item.success, 0);
    return { results, totalSuccess, attempted: workers * operationsPerWorker, durationMs: Date.now() - started };
}

// ==================== HTTP CLIENT ====================

class HttpClient {
    constructor(baseUrl, timeoutMs = 30000) {
        this.timeoutMs = timeoutMs;
        this.setBaseUrl(baseUrl);
    }

    setBaseUrl(baseUrl) {
        const parsed = new URL(baseUrl);
        this.baseUrl = baseUrl;
        this.host = parsed.hostname;
        this.port = Number(parsed.port) || 80;
    }

    request(method, urlPath, body = null, contentType = 'application/json', extra = {}) {
        return new Promise((resolve) => {
            const started = Date.now();
            let settled = false;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                result.durationMs = Date.now() - started;
                resolve(result);
            };

            let payload = null;
            if (body !== null && body !== undefined) {
                payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
            }

            const headers = {};
            if (payload) {
                if (contentType) headers['Content-Type'] = contentType;
                headers['Content-Length'] = payload.length;
            }
            headers['Connection'] = extra.agent ? 'keep-alive' : 'close';

            const options = {
                host: this.host,
                port: this.port,
                method,
                path: urlPath,
                headers,
                agent: extra.agent || false
            };

            let request;
            try {
                request = http.request(options, (response) => {
                    const chunks = [];
                    response.on('data', (chunk) => chunks.push(chunk));
                    response.on('end', () => finish({
                        statusCode: response.statusCode || 0,
                        headers: response.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                        error: null
                    }));
                    response.on('error', (error) => finish({
                        statusCode: 0, headers: {}, body: '', error: error.message
                    }));
                });
            } catch (error) {
                finish({ statusCode: 0, headers: {}, body: '', error: error.message });
                return;
            }

            request.setTimeout(this.timeoutMs, () => request.destroy(new Error('timeout')));
            request.on('error', (error) => finish({ statusCode: 0, headers: {}, body: '', error: error.message }));
            if (payload) request.write(payload);
            request.end();
        });
    }
}

// ==================== REDIS BACKEND (--redis) ====================
// Runs the very same test suite against Redis. RedisSyDBClient has the same request() interface as HttpClient and
// answers the SyDB HTTP API with the same JSON contract as JS_SyDB.js, but every database, collection and instance
// lives in Redis (RESP2 over a plain TCP socket, zero dependencies). Keys (all prefixed with "sydb:"):
//   sydb:databases                  SET     database names
//   sydb:d:<db>:collections         SET     collection names of a database
//   sydb:c:<db>:<coll>:s            STRING  schema (JSON array of fields)
//   sydb:c:<db>:<coll>:o            ZSET    instance ids in insertion order (score = sequence)
//   sydb:c:<db>:<coll>:d            HASH    instance id -> raw JSON document
//   sydb:c:<db>:<coll>:q            STRING  insertion sequence counter

const REDIS_POOL_SIZE = 16;
const REDIS_EMPTY_BUFFER = Buffer.alloc(0);
const REDIS_KEY_DATABASES = 'sydb:databases';
const SYDB_FIELD_TYPE = { STRING: 0, INTEGER: 1, FLOAT: 2, BOOLEAN: 3, ARRAY: 4, OBJECT: 5, NULL: 6 };

const redisKeys = {
    collections: (database) => `sydb:d:${database}:collections`,
    prefix: (database) => `sydb:c:${database}:`,
    order: (database, collection) => `sydb:c:${database}:${collection}:o`,
    docs: (database, collection) => `sydb:c:${database}:${collection}:d`,
    seq: (database, collection) => `sydb:c:${database}:${collection}:q`,
    schema: (database, collection) => `sydb:c:${database}:${collection}:s`
};

class RedisReplyError extends Error {}
class RedisConnectionError extends Error {}

function rethrowRedisError(error) {
    if (error instanceof RedisReplyError || error instanceof RedisConnectionError) throw error;
}

function redisEncodeCommand(args) {
    const parts = [Buffer.from(`*${args.length}\r\n`)];
    for (const arg of args) {
        const data = Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg), 'utf8');
        parts.push(Buffer.from(`$${data.length}\r\n`), data, Buffer.from('\r\n'));
    }
    return Buffer.concat(parts);
}

// Incremental RESP2 reply parser (handles pipelined replies and very large bulk strings)
class RedisReplyParser {
    constructor(onReply) {
        this.onReply = onReply;
        this.buffer = REDIS_EMPTY_BUFFER;
        this.stack = [];
        this.bulkLength = -1;
        this.parts = [];
        this.partBytes = 0;
        this.need = 0;
    }

    push(chunk) {
        if (this.need > 0) {
            this.parts.push(chunk);
            this.partBytes += chunk.length;
            if (this.partBytes < this.need) return;
            chunk = Buffer.concat(this.parts);
            this.parts = [];
            this.partBytes = 0;
            this.need = 0;
        }
        this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
        this.parse();
    }

    emit(value) {
        let current = value;
        while (true) {
            const top = this.stack[this.stack.length - 1];
            if (!top) {
                this.onReply(current);
                return;
            }
            top.items.push(current);
            if (top.items.length < top.size) return;
            this.stack.pop();
            current = top.items;
        }
    }

    parse() {
        const buffer = this.buffer;
        let position = 0;

        while (true) {
            if (this.bulkLength >= 0) {
                if (buffer.length - position < this.bulkLength + 2) break;
                const text = buffer.toString('utf8', position, position + this.bulkLength);
                position += this.bulkLength + 2;
                this.bulkLength = -1;
                this.emit(text);
                continue;
            }

            const lineEnd = buffer.indexOf('\r\n', position);
            if (lineEnd === -1) break;
            const type = buffer[position];
            const line = buffer.toString('utf8', position + 1, lineEnd);
            position = lineEnd + 2;

            if (type === 0x2b) {
                this.emit(line);
            } else if (type === 0x2d) {
                this.emit(new RedisReplyError(line));
            } else if (type === 0x3a) {
                this.emit(Number(line));
            } else if (type === 0x24) {
                const length = Number(line);
                if (length < 0) this.emit(null);
                else this.bulkLength = length;
            } else if (type === 0x2a) {
                const size = Number(line);
                if (size < 0) this.emit(null);
                else if (size === 0) this.emit([]);
                else this.stack.push({ size, items: [] });
            } else {
                throw new RedisConnectionError(`unexpected reply type byte ${type}`);
            }
        }

        this.buffer = position >= buffer.length ? REDIS_EMPTY_BUFFER : buffer.subarray(position);
        if (this.bulkLength >= 0) this.need = Math.max(0, this.bulkLength + 2 - this.buffer.length);
    }
}

// One TCP connection, pipelined, lazily (re)connected: after a Redis crash/restart the next command reconnects
class RedisConnection {
    constructor(config) {
        this.config = config;
        this.active = null;
        this.socket = null;
        this.connecting = null;
        this.pending = [];
    }

    ensure() {
        if (this.socket) return Promise.resolve(this.socket);
        if (this.connecting) return this.connecting;

        const { host, port, password, timeoutMs } = this.config;
        this.connecting = new Promise((resolve, reject) => {
            const socket = net.createConnection({ host, port });
            const parser = new RedisReplyParser((reply) => this.handleReply(reply));
            let ready = false;
            this.active = socket;
            socket.setNoDelay(true);
            socket.setTimeout(timeoutMs);

            const closeConnection = (message) => {
                const error = new RedisConnectionError(message);
                if (this.active === socket) {
                    this.active = null;
                    this.socket = null;
                    this.connecting = null;
                    const pending = this.pending;
                    this.pending = [];
                    for (const entry of pending) entry.reject(error);
                }
                if (!ready) reject(error);
                socket.destroy();
            };

            const becomeReady = () => {
                if (ready) return;
                ready = true;
                this.socket = socket;
                this.connecting = null;
                resolve(socket);
            };

            socket.on('data', (chunk) => {
                try {
                    parser.push(chunk);
                } catch (error) {
                    closeConnection(`invalid Redis reply: ${error.message}`);
                }
            });
            socket.on('error', (error) => closeConnection(error.message || 'connection error'));
            socket.on('close', () => closeConnection('connection closed'));
            socket.on('timeout', () => {
                if (!ready || this.pending.length > 0) closeConnection('timeout');
            });
            socket.once('connect', () => {
                if (!password) {
                    becomeReady();
                    return;
                }
                this.pending.push({ resolve: becomeReady, reject: (error) => closeConnection(error.message) });
                socket.write(redisEncodeCommand(['AUTH', password]));
            });
        });
        return this.connecting;
    }

    handleReply(reply) {
        const entry = this.pending.shift();
        if (!entry) return;
        if (reply instanceof Error) entry.reject(reply);
        else entry.resolve(reply);
    }

    async command(args) {
        const socket = await this.ensure();
        if (socket.destroyed) throw new RedisConnectionError('connection closed');
        return new Promise((resolve, reject) => {
            this.pending.push({ resolve, reject });
            socket.write(redisEncodeCommand(args));
        });
    }

    // Several commands in one network write; resolves with every reply (rejects on the first error reply)
    async pipeline(commands) {
        const socket = await this.ensure();
        if (socket.destroyed) throw new RedisConnectionError('connection closed');
        const replies = commands.map(() => new Promise((resolve, reject) => {
            this.pending.push({ resolve, reject });
        }));
        socket.write(Buffer.concat(commands.map(redisEncodeCommand)));
        return Promise.all(replies);
    }

    end() {
        const socket = this.active;
        this.active = null;
        this.socket = null;
        this.connecting = null;
        const pending = this.pending;
        this.pending = [];
        for (const entry of pending) entry.reject(new RedisConnectionError('connection closed'));
        if (socket) socket.destroy();
    }
}

class RedisPool {
    constructor(config, size) {
        this.connections = Array.from({ length: size }, () => new RedisConnection(config));
        this.next = 0;
    }

    pick() {
        const connection = this.connections[this.next];
        this.next = (this.next + 1) % this.connections.length;
        return connection;
    }

    command(args) {
        return this.pick().command(args);
    }

    pipeline(commands) {
        return this.pick().pipeline(commands);
    }

    close() {
        for (const connection of this.connections) connection.end();
    }
}

// Server-side Lua: every multi-key change is atomic, like a single write to the SyDB data file
const REDIS_LUA = {
    createCollection: `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return 1 end
if redis.call('SADD', KEYS[2], ARGV[2]) == 0 then return 2 end
redis.call('SET', KEYS[3], ARGV[3])
return 0
`,
    deleteCollection: `
redis.call('SREM', KEYS[1], ARGV[1])
redis.call('UNLINK', KEYS[2], KEYS[3], KEYS[4], KEYS[5])
return 1
`,
    deleteDatabase: `
local collections = redis.call('SMEMBERS', KEYS[2])
for _, collection in ipairs(collections) do
  local base = ARGV[2] .. collection
  redis.call('UNLINK', base .. ':o', base .. ':d', base .. ':q', base .. ':s')
end
redis.call('UNLINK', KEYS[2])
redis.call('SREM', KEYS[1], ARGV[1])
return #collections
`,
    insert: `
if redis.call('SISMEMBER', KEYS[4], ARGV[1]) == 0 then return 0 end
local sequence = redis.call('INCR', KEYS[3])
redis.call('ZADD', KEYS[1], sequence, ARGV[2])
redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
return 1
`,
    list: `
local ids = redis.call('ZRANGE', KEYS[1], 0, -1)
local out = {}
local total = #ids
local first = 1
while first <= total do
  local last = first + 999
  if last > total then last = total end
  local batch = {}
  for index = first, last do batch[#batch + 1] = ids[index] end
  local values = redis.call('HMGET', KEYS[2], unpack(batch))
  for index = 1, #values do
    if values[index] then out[#out + 1] = values[index] end
  end
  first = last + 1
end
return out
`,
    update: `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if current == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  return 1
end
return 0
`,
    deleteInstance: `
redis.call('ZREM', KEYS[1], ARGV[1])
return redis.call('HDEL', KEYS[2], ARGV[1])
`
};
const REDIS_LUA_SHA = {};

// ---------- SyDB semantics (ported from JS_SyDB.js so Redis answers exactly like the SyDB servers) ----------

function sydbError(message) {
    return `{"success":false,"error":"${message}"}`;
}

function sydbSuccess(message) {
    return `{"success":true,"message":"${message}"}`;
}

function sydbSuccessData(dataType, dataJson) {
    return `{"success":true,"${dataType}":${dataJson}}`;
}

function sydbHasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
}

function sydbValidatePathComponent(component) {
    if (!component || component.length === 0) return false;
    if (component.length >= 256) return false;
    if (component.includes('/')) return false;
    if (component.includes('\\')) return false;
    if (component === '.' || component === '..') return false;

    const allowedChars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-_.';
    for (let i = 0; i < component.length; i++) {
        if (!allowedChars.includes(component[i])) return false;
    }
    return true;
}

function sydbValidateFieldName(fieldName) {
    if (!fieldName || fieldName.length === 0) return false;
    if (fieldName.length >= 64) return false;
    for (let i = 0; i < fieldName.length; i++) {
        const ch = fieldName[i];
        if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_')) {
            return false;
        }
    }
    return true;
}

function sydbParseFieldType(typeString) {
    if (!typeString) return SYDB_FIELD_TYPE.NULL;
    const typeMap = {
        string: SYDB_FIELD_TYPE.STRING,
        int: SYDB_FIELD_TYPE.INTEGER,
        integer: SYDB_FIELD_TYPE.INTEGER,
        float: SYDB_FIELD_TYPE.FLOAT,
        bool: SYDB_FIELD_TYPE.BOOLEAN,
        boolean: SYDB_FIELD_TYPE.BOOLEAN,
        array: SYDB_FIELD_TYPE.ARRAY,
        object: SYDB_FIELD_TYPE.OBJECT
    };
    const mapped = typeMap[typeString.toLowerCase().trim()];
    return mapped === undefined ? SYDB_FIELD_TYPE.NULL : mapped;
}

function sydbFieldTypeToString(fieldType) {
    const reverseMap = {
        [SYDB_FIELD_TYPE.STRING]: 'string',
        [SYDB_FIELD_TYPE.INTEGER]: 'int',
        [SYDB_FIELD_TYPE.FLOAT]: 'float',
        [SYDB_FIELD_TYPE.BOOLEAN]: 'bool',
        [SYDB_FIELD_TYPE.ARRAY]: 'array',
        [SYDB_FIELD_TYPE.OBJECT]: 'object',
        [SYDB_FIELD_TYPE.NULL]: 'null'
    };
    return reverseMap[fieldType] || 'null';
}

function sydbFieldValueValid(fieldName, value, type) {
    if (!fieldName || !sydbValidateFieldName(fieldName)) return false;
    if (!value || value.length === 0) return true;
    if (value.length >= 4096) return false;

    switch (type) {
        case SYDB_FIELD_TYPE.INTEGER:
            return !isNaN(parseInt(value, 10));
        case SYDB_FIELD_TYPE.FLOAT:
            return !isNaN(parseFloat(value));
        case SYDB_FIELD_TYPE.BOOLEAN:
            return value === 'true' || value === 'false' || value === '1' || value === '0';
        default:
            return true;
    }
}

function sydbParseStoredSchema(text) {
    if (!text) return null;
    try {
        const fields = JSON.parse(text);
        return Array.isArray(fields) ? fields : null;
    } catch (error) {
        return null;
    }
}

function sydbJsonGetString(jsonData, key) {
    if (!jsonData || !key || key.length >= 200) return null;

    try {
        const json = JSON.parse(jsonData);
        const value = json[key];
        return value !== undefined ? String(value) : null;
    } catch (error) {
        const searchPattern = `"${key}":"`;
        const valueStart = jsonData.indexOf(searchPattern);
        if (valueStart === -1) {
            const searchPattern2 = `"${key}":`;
            const valueStart2 = jsonData.indexOf(searchPattern2);
            if (valueStart2 === -1) return null;

            const valueStartPos = valueStart2 + searchPattern2.length;
            let valueEnd = jsonData.indexOf(',', valueStartPos);
            if (valueEnd === -1) valueEnd = jsonData.indexOf('}', valueStartPos);
            if (valueEnd === -1) return null;

            let value = jsonData.substring(valueStartPos, valueEnd).trim();
            if (value.startsWith('"') && value.endsWith('"')) {
                value = value.substring(1, value.length - 1);
            }
            return value;
        }

        const valueStartPos = valueStart + searchPattern.length;
        const valueEnd = jsonData.indexOf('"', valueStartPos);
        if (valueEnd === -1) return null;
        return jsonData.substring(valueStartPos, valueEnd);
    }
}

function sydbJsonGetInteger(jsonData, key) {
    if (!jsonData || !key) return 0;
    const stringValue = sydbJsonGetString(jsonData, key);
    return stringValue ? parseInt(stringValue, 10) : 0;
}

function sydbMatchesQuery(jsonData, query) {
    if (!jsonData) return false;
    if (!query || query.length === 0) return true;
    if (query.length >= 1024) return false;

    for (const token of query.split(',')) {
        const trimmedToken = token.trim();
        if (!trimmedToken) continue;

        const colonPos = trimmedToken.indexOf(':');
        if (colonPos === -1) return false;

        const fieldName = trimmedToken.substring(0, colonPos).trim();
        let expectedValue = trimmedToken.substring(colonPos + 1).trim();

        if (expectedValue.startsWith('"') && expectedValue.endsWith('"')) {
            expectedValue = expectedValue.substring(1, expectedValue.length - 1);
        }

        if (!sydbValidateFieldName(fieldName)) return false;

        const actualStringValue = sydbJsonGetString(jsonData, fieldName);
        if (actualStringValue) {
            if (actualStringValue !== expectedValue) return false;
        } else {
            const actualIntegerValue = sydbJsonGetInteger(jsonData, fieldName);
            const expectedIntegerValue = parseInt(expectedValue, 10);
            if (actualIntegerValue !== expectedIntegerValue) return false;
        }
    }
    return true;
}

function sydbBuildJsonArray(items) {
    if (!items || items.length === 0) return '[]';
    const itemsAreJson = Boolean(items[0] && items[0].length > 0 && items[0][0] === '{');
    const quote = itemsAreJson ? '' : '"';
    return `[${items.filter(Boolean).map((item) => quote + item + quote).join(',')}]`;
}

function sydbUrlDecode(encodedString) {
    if (!encodedString) return '';
    return decodeURIComponent(encodedString.replace(/\+/g, ' '));
}

function sydbParsePath(requestPath) {
    if (!requestPath) return null;

    const components = { databaseName: '', collectionName: '', instanceId: '' };
    let current = requestPath;

    if (!current.startsWith('/api/databases/')) return null;
    current = current.substring(15);

    const databaseNameEnd = current.indexOf('/');
    if (databaseNameEnd === -1) {
        if (current.length >= 256 || current.length === 0) return null;
        components.databaseName = current;
        return components;
    }

    if (databaseNameEnd >= 256 || databaseNameEnd === 0) return null;
    components.databaseName = current.substring(0, databaseNameEnd);
    current = current.substring(databaseNameEnd + 1);

    if (current.length === 0) return components;

    if (current.startsWith('collections/')) {
        current = current.substring(12);

        const collectionNameEnd = current.indexOf('/');
        if (collectionNameEnd === -1) {
            if (current.length >= 256 || current.length === 0) return null;
            components.collectionName = current;
            return components;
        }

        if (collectionNameEnd >= 256 || collectionNameEnd === 0) return null;
        components.collectionName = current.substring(0, collectionNameEnd);
        current = current.substring(collectionNameEnd + 1);

        if (current.startsWith('instances/')) {
            current = current.substring(10);
            if (current.length >= 37 || current.length === 0) return null;
            components.instanceId = current;
        } else if (current === 'schema') {
            return components;
        } else if (current === 'instances') {
            return components;
        }
    }

    return components;
}

function sydbWrapUnparsableDocument(rawJson, identifier, timestamp) {
    // Same fallback as JS_SyDB.js when the body is not valid JSON
    const prefix = timestamp === null ? `{"_id":"${identifier}",` : `{"_id":"${identifier}","_created_at":${timestamp},`;
    if (rawJson.startsWith('{') && rawJson.endsWith('}')) {
        return `${prefix}${rawJson.substring(1, rawJson.length - 1)}}`;
    }
    return `${prefix.slice(0, -1)},"data":${JSON.stringify(rawJson)}}`;
}

class RedisSyDBClient {
    constructor(opts) {
        this.isRedis = true;
        this.host = opts.redisHost;
        this.port = opts.redisPort;
        this.timeoutMs = opts.timeoutMs;
        this.redisVersion = null;
        this.pool = new RedisPool({
            host: opts.redisHost,
            port: opts.redisPort,
            password: opts.redisPassword || null,
            timeoutMs: opts.timeoutMs
        }, REDIS_POOL_SIZE);
    }

    close() {
        this.pool.close();
    }

    // Redis equivalent of a half-sent HTTP request: a command that is never completed, then the socket is dropped
    abortedRequest() {
        return new Promise((resolve) => {
            const socket = net.createConnection({ host: this.host, port: this.port });
            socket.on('error', () => resolve());
            socket.on('connect', () => {
                socket.write('*3\r\n$3\r\nSET\r\n$14\r\nsydb:aborted:k\r\n$1000\r\nhalf-sent');
            });
            setTimeout(() => {
                socket.destroy();
                resolve();
            }, 10);
        });
    }

    async request(method, urlPath, body = null, contentType = 'application/json', extra = {}) {
        const started = Date.now();
        const context = {
            method: method || 'GET',
            path: urlPath || '/',
            body: body === null || body === undefined ? '' : (Buffer.isBuffer(body) ? body.toString() : String(body)),
            response: { statusCode: 200, headers: { 'content-type': 'application/json' }, body: '' }
        };

        let result;
        try {
            await this.route(context);
            result = {
                statusCode: context.response.statusCode,
                headers: context.response.headers,
                body: context.response.body,
                error: null
            };
        } catch (error) {
            if (error instanceof RedisConnectionError) {
                result = { statusCode: 0, headers: {}, body: '', error: error.message };
            } else if (error instanceof RedisReplyError) {
                result = {
                    statusCode: 500,
                    headers: { 'content-type': 'application/json' },
                    body: sydbError(`Redis error: ${error.message}`.replace(/["\\\r\n]/g, ' ')),
                    error: null
                };
            } else {
                result = {
                    statusCode: 500,
                    headers: { 'content-type': 'application/json' },
                    body: '{"success":false,"error":"Internal server error"}',
                    error: null
                };
            }
        }
        result.durationMs = Date.now() - started;
        return result;
    }

    methodNotAllowed(response, allow) {
        response.statusCode = 405;
        response.headers.allow = allow;
        response.body = sydbError('Method not allowed');
    }

    notFound(response) {
        response.statusCode = 404;
        response.body = '{"success":false,"error":"Endpoint not found"}';
    }

    async script(name, keys, args) {
        const source = REDIS_LUA[name];
        if (!REDIS_LUA_SHA[name]) REDIS_LUA_SHA[name] = crypto.createHash('sha1').update(source).digest('hex');
        const params = [String(keys.length), ...keys, ...args];
        try {
            return await this.pool.command(['EVALSHA', REDIS_LUA_SHA[name], ...params]);
        } catch (error) {
            if (error instanceof RedisReplyError && /NOSCRIPT/i.test(error.message)) {
                return this.pool.command(['EVAL', source, ...params]);
            }
            throw error;
        }
    }

    async databaseExists(databaseName) {
        return (await this.pool.command(['SISMEMBER', REDIS_KEY_DATABASES, databaseName])) === 1;
    }

    async collectionExists(databaseName, collectionName) {
        return (await this.pool.command(['SISMEMBER', redisKeys.collections(databaseName), collectionName])) === 1;
    }

    async listDatabaseNames() {
        const names = await this.pool.command(['SMEMBERS', REDIS_KEY_DATABASES]);
        return names.filter((name) => sydbValidatePathComponent(name)).sort();
    }

    // 0 = created, 1 = database missing, 2 = collection already exists
    async createCollectionRecord(databaseName, collectionName, fields) {
        return this.script('createCollection', [
            REDIS_KEY_DATABASES,
            redisKeys.collections(databaseName),
            redisKeys.schema(databaseName, collectionName)
        ], [databaseName, collectionName, JSON.stringify(fields)]);
    }

    // ---------- routing (same decisions as httpRouteRequest in JS_SyDB.js) ----------

    async route(context) {
        const { method, path: requestPath, body, response } = context;
        const cleanPath = requestPath.split('?')[0];

        if (cleanPath === '/api/metrics' || cleanPath.startsWith('/api/metrics/')) {
            await this.routeMetrics(context, cleanPath);
            return;
        }

        if (cleanPath === '/health' || cleanPath === '/health/') {
            if (method === 'GET') {
                await this.pool.command(['PING']);
                response.body = '{"success":true,"status":"ok"}';
            } else {
                this.methodNotAllowed(response, 'GET');
            }
            return;
        }

        const components = sydbParsePath(requestPath);

        if (components && components.databaseName) {
            const { databaseName, collectionName, instanceId } = components;

            if (method === 'GET') {
                if (!collectionName && !instanceId) {
                    response.body = await this.apiListCollections(databaseName);
                    return;
                } else if (collectionName && requestPath.includes('/schema')) {
                    response.body = await this.apiGetSchema(databaseName, collectionName);
                    return;
                } else if (collectionName && !instanceId) {
                    const url = new URL(`http://localhost${requestPath}`);
                    const query = url.searchParams.get('query');
                    response.body = await this.apiListInstances(databaseName, collectionName, query);
                    return;
                }
            } else if (method === 'POST') {
                if (collectionName && !instanceId) {
                    if (body) {
                        response.body = await this.apiInsertInstance(databaseName, collectionName, body);
                    } else {
                        response.body = '{"success":false,"error":"Request body is required"}';
                    }
                    return;
                } else if (!collectionName && !instanceId) {
                    if (body) {
                        response.body = await this.apiCreateCollection(databaseName, body);
                    } else {
                        response.body = '{"success":false,"error":"Request body is required"}';
                    }
                    return;
                }
            } else if (method === 'PUT') {
                if (collectionName && instanceId) {
                    if (body) {
                        response.body = await this.apiUpdateInstance(databaseName, collectionName, instanceId, body);
                    } else {
                        response.body = '{"success":false,"error":"Request body is required"}';
                    }
                    return;
                }
            } else if (method === 'DELETE') {
                if (collectionName && instanceId) {
                    response.body = await this.apiDeleteInstance(databaseName, collectionName, instanceId);
                    return;
                } else if (collectionName && !instanceId) {
                    response.body = await this.apiDeleteCollection(databaseName, collectionName);
                    return;
                } else if (!collectionName && !instanceId) {
                    response.body = await this.apiDeleteDatabase(databaseName);
                    return;
                }
            }
        }

        if (method === 'GET') {
            if (requestPath === '/api/databases') {
                response.body = await this.apiListDatabases();
            } else {
                this.notFound(response);
            }
        } else if (method === 'POST') {
            if (requestPath === '/api/databases') {
                if (body) {
                    try {
                        const request = JSON.parse(body);
                        const databaseName = request.name;
                        if (databaseName) {
                            response.body = await this.apiCreateDatabase(databaseName);
                        } else {
                            response.body = '{"success":false,"error":"Database name is required"}';
                        }
                    } catch (error) {
                        rethrowRedisError(error);
                        response.body = '{"success":false,"error":"Invalid request format"}';
                    }
                } else {
                    response.body = '{"success":false,"error":"Request body is required"}';
                }
            } else if (requestPath === '/api/execute') {
                if (body) {
                    response.body = await this.apiExecuteCommand(body);
                } else {
                    response.body = '{"success":false,"error":"Request body is required"}';
                }
            } else {
                this.notFound(response);
            }
        } else if (method === 'PUT') {
            this.notFound(response);
        } else if (method === 'DELETE') {
            this.notFound(response);
        } else {
            this.methodNotAllowed(response, 'GET, POST, PUT, DELETE');
        }
    }

    async routeMetrics(context, cleanPath) {
        const response = context.response;
        if (context.method !== 'GET') {
            this.methodNotAllowed(response, 'GET');
            return;
        }

        const section = cleanPath.substring('/api/metrics'.length).replace(/\/+$/, '');
        if (section === '') {
            const instance = await this.buildInstanceMetrics();
            response.body = `{"success":true,"metrics":${JSON.stringify({ timestamp: new Date().toISOString(), instance })}}`;
        } else if (section === '/instance') {
            response.body = `{"success":true,"instance":${JSON.stringify(await this.buildInstanceMetrics())}}`;
        } else {
            this.notFound(response);
        }
    }

    async buildInstanceMetrics() {
        const text = await this.pool.command(['INFO', 'server']);
        const info = {};
        for (const line of String(text).split('\r\n')) {
            const separator = line.indexOf(':');
            if (line && line[0] !== '#' && separator > 0) info[line.slice(0, separator)] = line.slice(separator + 1);
        }
        this.redisVersion = info.redis_version || this.redisVersion;
        const uptime = Number(info.uptime_in_seconds) || 0;
        return {
            id: info.run_id || 'redis',
            status: 'running',
            pid: Number(info.process_id) || null,
            port: this.port,
            node_version: `redis-${info.redis_version || 'unknown'}`,
            platform: String(info.os || 'unknown').split(' ')[0].toLowerCase(),
            base_directory: `redis://${this.host}:${this.port}`,
            started_at: new Date(Date.now() - uptime * 1000).toISOString(),
            uptime_seconds: uptime
        };
    }

    // ---------- API handlers (same responses as the httpApi* methods of JS_SyDB.js) ----------

    async apiListDatabases() {
        const databases = await this.listDatabaseNames();
        return sydbSuccessData('databases', sydbBuildJsonArray(databases));
    }

    async apiCreateDatabase(databaseName) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');

        const added = await this.pool.command(['SADD', REDIS_KEY_DATABASES, databaseName]);
        return added === 1 ? sydbSuccess('Database created successfully') : sydbError('Database already exists');
    }

    async apiDeleteDatabase(databaseName) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');

        await this.script('deleteDatabase', [REDIS_KEY_DATABASES, redisKeys.collections(databaseName)],
            [databaseName, redisKeys.prefix(databaseName)]);
        return sydbSuccess('Database deleted successfully');
    }

    async apiListCollections(databaseName) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!(await this.databaseExists(databaseName))) return sydbError('Database does not exist');

        const names = await this.pool.command(['SMEMBERS', redisKeys.collections(databaseName)]);
        const collections = names.filter((name) => sydbValidatePathComponent(name)).sort();
        return sydbSuccessData('collections', sydbBuildJsonArray(collections));
    }

    async apiCreateCollection(databaseName, requestBody) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!requestBody || requestBody.length === 0) return sydbError('Request body is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!(await this.databaseExists(databaseName))) return sydbError('Database does not exist');

        try {
            const request = JSON.parse(requestBody);
            const collectionName = request.name;

            if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
            if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');
            if (await this.collectionExists(databaseName, collectionName)) return sydbError('Collection already exists');

            const schema = request.schema;
            if (!schema || !Array.isArray(schema)) return sydbError('Invalid schema format: missing "schema" field');

            const fields = [];
            for (const fieldSchema of schema) {
                fields.push({
                    name: String(fieldSchema.name),
                    type: sydbParseFieldType(fieldSchema.type),
                    required: fieldSchema.required === true,
                    indexed: fieldSchema.indexed === true
                });
            }

            if (fields.length === 0) return sydbError('No valid fields found in schema');

            const created = await this.createCollectionRecord(databaseName, collectionName, fields);
            return created === 0 ? sydbSuccess('Collection created successfully') : sydbError('Failed to create collection');
        } catch (error) {
            rethrowRedisError(error);
            return sydbError('Invalid request format');
        }
    }

    async apiDeleteCollection(databaseName, collectionName) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        await this.script('deleteCollection', [
            redisKeys.collections(databaseName),
            redisKeys.order(databaseName, collectionName),
            redisKeys.docs(databaseName, collectionName),
            redisKeys.seq(databaseName, collectionName),
            redisKeys.schema(databaseName, collectionName)
        ], [collectionName]);
        return sydbSuccess('Collection deleted successfully');
    }

    async apiGetSchema(databaseName, collectionName) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        const [databaseKnown, collectionKnown, schemaText] = await this.pool.pipeline([
            ['SISMEMBER', REDIS_KEY_DATABASES, databaseName],
            ['SISMEMBER', redisKeys.collections(databaseName), collectionName],
            ['GET', redisKeys.schema(databaseName, collectionName)]
        ]);
        if (databaseKnown !== 1 || collectionKnown !== 1) return sydbError('Database or collection does not exist');

        const stored = sydbParseStoredSchema(schemaText);
        if (!stored) return sydbError('Failed to load schema');

        const fields = stored.map((field) => ({
            name: field.name,
            type: sydbFieldTypeToString(field.type),
            required: field.required === true,
            indexed: field.indexed === true
        }));
        return sydbSuccessData('schema', `{"fields":${JSON.stringify(fields)}}`);
    }

    async apiListInstances(databaseName, collectionName, query) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        // A missing database / collection simply has no keys: the SyDB servers answer with an empty list too
        const documents = await this.script('list', [
            redisKeys.order(databaseName, collectionName),
            redisKeys.docs(databaseName, collectionName)
        ], []);

        let instances = documents;
        if (query && query.length > 0) {
            const decodedQuery = sydbUrlDecode(query);
            instances = documents.filter((document) => sydbMatchesQuery(document, decodedQuery));
        }
        return sydbSuccessData('instances', sydbBuildJsonArray(instances));
    }

    async apiInsertInstance(databaseName, collectionName, instanceJson) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!instanceJson || instanceJson.length === 0) return sydbError('Instance data is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        const [databaseKnown, collectionKnown, schemaText] = await this.pool.pipeline([
            ['SISMEMBER', REDIS_KEY_DATABASES, databaseName],
            ['SISMEMBER', redisKeys.collections(databaseName), collectionName],
            ['GET', redisKeys.schema(databaseName, collectionName)]
        ]);

        // Missing database / collection are created on the fly, like the SyDB servers do
        if (databaseKnown !== 1) {
            await this.pool.command(['SADD', REDIS_KEY_DATABASES, databaseName]);
        }

        let schemaFields = null;
        if (collectionKnown !== 1) {
            const defaultFields = [];
            try {
                const instanceObj = JSON.parse(instanceJson);
                for (const key in instanceObj) {
                    if (key !== '_id' && key !== '_created_at') {
                        defaultFields.push({ name: key, type: SYDB_FIELD_TYPE.STRING, required: false, indexed: false });
                    }
                }
            } catch (error) {
                defaultFields.push({ name: 'data', type: SYDB_FIELD_TYPE.STRING, required: false, indexed: false });
            }
            if (defaultFields.length === 0) {
                defaultFields.push({ name: 'data', type: SYDB_FIELD_TYPE.STRING, required: false, indexed: false });
            }
            await this.createCollectionRecord(databaseName, collectionName, defaultFields);
        } else {
            schemaFields = sydbParseStoredSchema(schemaText);
        }

        // Enforce the collection schema (required fields and field types) on insert.
        // Documents that share no field with the schema are kept as free-form documents.
        if (schemaFields && schemaFields.length > 0) {
            let parsedInstance = null;
            try {
                parsedInstance = JSON.parse(instanceJson);
            } catch (error) {
                parsedInstance = null;
            }

            if (parsedInstance && typeof parsedInstance === 'object' && !Array.isArray(parsedInstance)) {
                const sharesFields = schemaFields.some((field) => sydbHasOwn(parsedInstance, field.name));

                if (sharesFields) {
                    for (const field of schemaFields) {
                        const safeName = String(field.name).replace(/[^A-Za-z0-9_]/g, '');
                        const rawValue = sydbHasOwn(parsedInstance, field.name) ? parsedInstance[field.name] : undefined;

                        if (rawValue === undefined || rawValue === null) {
                            if (field.required) return sydbError(`Required field '${safeName}' is missing`);
                            continue;
                        }

                        if ((field.type === SYDB_FIELD_TYPE.INTEGER ||
                             field.type === SYDB_FIELD_TYPE.FLOAT ||
                             field.type === SYDB_FIELD_TYPE.BOOLEAN) &&
                            sydbValidateFieldName(field.name)) {
                            const valueText = typeof rawValue === 'object' ? JSON.stringify(rawValue) : String(rawValue);
                            if (!sydbFieldValueValid(field.name, valueText, field.type)) {
                                return sydbError(`Invalid value for field '${safeName}'`);
                            }
                        }
                    }
                }
            }
        }

        let uuid = sydbJsonGetString(instanceJson, '_id');
        let finalInstanceJson = instanceJson;

        if (!uuid) {
            uuid = crypto.randomUUID();
            try {
                const instanceObj = JSON.parse(instanceJson);
                instanceObj._id = uuid;
                finalInstanceJson = JSON.stringify(instanceObj);
            } catch (error) {
                finalInstanceJson = sydbWrapUnparsableDocument(instanceJson, uuid, null);
            }
        }

        const storedId = sydbJsonGetString(finalInstanceJson, '_id') || crypto.randomUUID();
        const timestamp = Math.floor(Date.now() / 1000);

        let completeJson;
        try {
            const instanceObj = JSON.parse(finalInstanceJson);
            if (!instanceObj._id) instanceObj._id = storedId;
            if (!instanceObj._created_at) instanceObj._created_at = timestamp;
            completeJson = JSON.stringify(instanceObj);
        } catch (error) {
            completeJson = sydbWrapUnparsableDocument(finalInstanceJson, storedId, timestamp);
        }

        const inserted = await this.script('insert', [
            redisKeys.order(databaseName, collectionName),
            redisKeys.docs(databaseName, collectionName),
            redisKeys.seq(databaseName, collectionName),
            redisKeys.collections(databaseName)
        ], [collectionName, storedId, completeJson]);

        if (inserted === 1) {
            return `{"success":true,"id":"${uuid}","message":"Instance created successfully"}`;
        }
        return sydbError('Failed to insert instance into collection');
    }

    async apiUpdateInstance(databaseName, collectionName, instanceId, updateJson) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!instanceId || instanceId.length === 0) return sydbError('Instance ID is required');
        if (!updateJson || updateJson.length === 0) return sydbError('Update data is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        const [databaseKnown, collectionKnown] = await this.pool.pipeline([
            ['SISMEMBER', REDIS_KEY_DATABASES, databaseName],
            ['SISMEMBER', redisKeys.collections(databaseName), collectionName]
        ]);
        if (databaseKnown !== 1) await this.pool.command(['SADD', REDIS_KEY_DATABASES, databaseName]);
        if (collectionKnown !== 1) {
            await this.createCollectionRecord(databaseName, collectionName,
                [{ name: 'data', type: SYDB_FIELD_TYPE.STRING, required: false, indexed: false }]);
        }

        const docsKey = redisKeys.docs(databaseName, collectionName);

        // Optimistic compare-and-set: concurrent updates of one instance are merged without losing fields
        for (let attempt = 0; attempt < 500; attempt++) {
            const original = await this.pool.command(['HGET', docsKey, instanceId]);
            if (original === null) return sydbSuccess('Instance updated successfully');

            let updated;
            try {
                const originalObj = JSON.parse(original);
                const updateObj = JSON.parse(updateJson);
                const mergedObj = { ...originalObj, ...updateObj };
                mergedObj._id = instanceId;
                if (originalObj._created_at) {
                    mergedObj._created_at = originalObj._created_at;
                }
                updated = JSON.stringify(mergedObj);
            } catch (error) {
                return sydbSuccess('Instance updated successfully');
            }

            const swapped = await this.script('update', [docsKey], [instanceId, original, updated]);
            if (swapped === 1) return sydbSuccess('Instance updated successfully');
            await sleep(Math.floor(Math.random() * Math.min(20, attempt + 1)));
        }
        return sydbError('Failed to update instance (concurrent modification)');
    }

    async apiDeleteInstance(databaseName, collectionName, instanceId) {
        if (!databaseName || databaseName.length === 0) return sydbError('Database name is required');
        if (!collectionName || collectionName.length === 0) return sydbError('Collection name is required');
        if (!instanceId || instanceId.length === 0) return sydbError('Instance ID is required');
        if (!sydbValidatePathComponent(databaseName)) return sydbError('Invalid database name');
        if (!sydbValidatePathComponent(collectionName)) return sydbError('Invalid collection name');

        await this.script('deleteInstance', [
            redisKeys.order(databaseName, collectionName),
            redisKeys.docs(databaseName, collectionName)
        ], [instanceId]);
        return sydbSuccess('Instance deleted successfully');
    }

    async apiExecuteCommand(commandJson) {
        if (!commandJson || commandJson.length === 0) return sydbError('Command JSON is required');

        try {
            const request = JSON.parse(commandJson);
            const command = request.command;

            if (!command) return sydbError('Command field is required');

            let result = '';
            if (command === 'list') {
                result = JSON.stringify(await this.listDatabaseNames());
            } else if (command === 'schema') {
                const args = request.arguments || [];
                if (args.length >= 2) {
                    result = await this.apiGetSchema(args[0], args[1]);
                } else {
                    return sydbError('Database and collection names required for schema command');
                }
            } else {
                result = `Command "${command}" executed`;
            }

            return `{"success":true,"result":${JSON.stringify(result)},"command":"${command}"}`;
        } catch (error) {
            rethrowRedisError(error);
            return sydbError('Invalid command format');
        }
    }
}

// ---------- --redis option handling ----------

function parseRedisUrl(text) {
    let value = String(text).trim();
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `redis://${value}`;
    try {
        const parsed = new URL(value);
        return {
            host: parsed.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1',
            port: Number(parsed.port) || 6379,
            password: parsed.password ? decodeURIComponent(parsed.password) : null
        };
    } catch (error) {
        throw new Error(`Invalid Redis URL: ${text}`);
    }
}

// normalizeOptions() only understands HTTP URLs / ports: in Redis mode those two are interpreted by applyRedisOptions
function redisSafeOptions(options) {
    return options && options.redis ? { ...options, url: undefined, port: undefined } : options;
}

// Keeps every normal option working: --url / --port / --managed / --base-dir / ... apply to the Redis server
function applyRedisOptions(opts, input) {
    const raw = input || {};
    opts.redis = Boolean(raw.redis);
    if (!opts.redis) return opts;

    let host = '127.0.0.1';
    let port = 6379;
    let password = null;

    const urlText = (typeof raw.redis === 'string' && raw.redis.length > 0) ? raw.redis
        : ((typeof raw.redisUrl === 'string' && raw.redisUrl.length > 0) ? raw.redisUrl
            : ((typeof raw.url === 'string' && raw.url.length > 0) ? raw.url : null));
    if (urlText) {
        const parsed = parseRedisUrl(urlText);
        host = parsed.host;
        port = parsed.port;
        password = parsed.password;
    }

    if (typeof raw.redisHost === 'string' && raw.redisHost.length > 0) host = raw.redisHost;

    const explicitPort = raw.redisPort !== undefined ? raw.redisPort : raw.port;
    if (Number.isInteger(Number(explicitPort)) && Number(explicitPort) > 0 && Number(explicitPort) <= 65535) {
        port = Number(explicitPort);
    }

    if (typeof raw.redisPassword === 'string' && raw.redisPassword.length > 0) password = raw.redisPassword;

    opts.redisHost = host;
    opts.redisPort = port;
    opts.redisPassword = password;
    opts.redisBin = (typeof raw.redisBin === 'string' && raw.redisBin.length > 0) ? raw.redisBin : 'redis-server';
    opts.host = host;
    opts.port = port;
    opts.url = `redis://${host.includes(':') ? `[${host}]` : host}:${port}`;
    return opts;
}

// Managed mode: a private redis-server with AOF + fsync on every write, so acknowledged writes survive SIGKILL
function redisServerArguments(opts) {
    const bindHost = opts.host === 'localhost' ? '127.0.0.1' : opts.host;
    const args = [
        '--port', String(opts.port),
        '--bind', bindHost,
        '--dir', opts.baseDir,
        '--appendonly', 'yes',
        '--appendfsync', 'always',
        '--save', '',
        '--protected-mode', 'no'
    ];
    if (opts.redisPassword) args.push('--requirepass', opts.redisPassword);
    return args;
}

// ==================== SERVER MANAGER (managed SyDB server child process) ====================

class ServerManager {
    constructor(run) {
        this.run = run;
        this.child = null;
        this.exitPromise = null;
        this.exited = true;
        this.managed = false;
        this.startedByTest = false;
    }

    async isReachable() {
        const response = await this.run.client.request('GET', '/api/databases');
        if (response.statusCode !== 200) return false;
        const json = parseJson(response.body);
        return Boolean(json && json.success === true);
    }

    async waitForReady(timeoutSeconds = 10) {
        for (let i = 0; i < timeoutSeconds * 10; i++) {
            if (this.child && this.exited) return false;
            if (await this.isReachable()) return true;
            await sleep(100);
        }
        return false;
    }

    async start() {
        if (this.child) return true;
        const opts = this.run.opts;
        try {
            fs.mkdirSync(opts.baseDir, { recursive: true });
        } catch (error) {
            // server will try again
        }

        const args = opts.redis ? redisServerArguments(opts) : [opts.sydbPath, '--server', String(opts.port)];
        if (opts.verbose && !opts.redis) args.push('--verbose');

        this.exited = false;
        const child = spawn(opts.redis ? opts.redisBin : process.execPath, args, {
            env: opts.redis ? { ...process.env } : { ...process.env, SYDB_BASE_DIR: opts.baseDir },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        this.child = child;

        child.stdout.on('data', (data) => this.run.vlog(`[server] ${String(data).trimEnd()}`));
        child.stderr.on('data', (data) => this.run.vlog(`[server:stderr] ${String(data).trimEnd()}`));
        this.exitPromise = new Promise((resolve) => {
            child.on('exit', (code, signal) => {
                this.exited = true;
                resolve({ code, signal });
            });
            child.on('error', () => {
                this.exited = true;
                resolve({ code: -1, signal: null });
            });
        });

        await sleep(300);
        const ready = await this.waitForReady(10);
        if (!ready) {
            await this.kill();
            return false;
        }
        this.startedByTest = true;
        return true;
    }

    async stop() {
        if (!this.child) return false;
        const child = this.child;
        try {
            child.kill('SIGTERM');
        } catch (error) {
            // ignore
        }
        const result = await Promise.race([this.exitPromise, sleep(3000).then(() => null)]);
        if (result === null) {
            try {
                child.kill('SIGKILL');
            } catch (error) {
                // ignore
            }
            await this.exitPromise;
        }
        this.child = null;
        return true;
    }

    async kill() {
        if (!this.child) return false;
        try {
            this.child.kill('SIGKILL');
        } catch (error) {
            // ignore
        }
        await this.exitPromise;
        this.child = null;
        return true;
    }

    async crashAndRestart() {
        await this.kill();
        await sleep(200);
        return this.start();
    }

    async gracefulRestart() {
        await this.stop();
        await sleep(200);
        return this.start();
    }
}

// ==================== TEST RUN (state + helpers for one execution) ====================

class TestRun {
    constructor(opts) {
        this.opts = opts;
        this.c = makePalette(opts.color);
        this.client = opts.redis ? new RedisSyDBClient(opts) : new HttpClient(opts.url, opts.timeoutMs);
        this.server = new ServerManager(this);
        this.steps = [];
        this.levelReports = [];
        this.currentLevel = null;
        this.currentSuite = '';
        this.levelStepCounter = 0;
        this.createdDbs = new Set();
        this.uniqCounter = 0;
        this.runId = Date.now().toString(36);
        this.startedAtMs = Date.now();
        this.startedAtIso = new Date().toISOString();
        this.fileChecks = false;
        this.fatalError = null;
        this.throughput = null;
        this.serverInfo = null;
    }

    // ---------- output ----------

    out(line = '') {
        if (!this.opts.silent) console.log(line);
    }

    vlog(line) {
        if (this.opts.verbose && !this.opts.silent) {
            console.log(`${this.c.yellow}  [VERBOSE] ${line}${this.c.reset}`);
        }
    }

    banner(title, lines = []) {
        const { c } = this;
        this.out(`${c.cyan}${c.bold}\n===============================================${c.reset}`);
        this.out(`${c.cyan}${c.bold}   ${title}${c.reset}`);
        this.out(`${c.cyan}${c.bold}===============================================${c.reset}`);
        for (const line of lines) this.out(line);
        if (lines.length > 0) this.out(`${c.cyan}${c.bold}===============================================${c.reset}\n`);
    }

    beginLevel(level) {
        this.currentLevel = {
            level,
            name: LEVEL_NAMES[level],
            startedAt: new Date().toISOString(),
            startMs: Date.now(),
            steps: []
        };
        this.levelStepCounter = 0;
        if (level !== 4) this.banner(`LEVEL ${level} - ${LEVEL_NAMES[level]}`);
    }

    endLevel() {
        const level = this.currentLevel;
        if (!level) return;
        level.finishedAt = new Date().toISOString();
        level.durationMs = Date.now() - level.startMs;
        level.summary = summarizeSteps(level.steps);
        delete level.startMs;
        this.levelReports.push(level);
        const s = level.summary;
        if (level.level !== 4) {
            this.out(`\n${this.c.yellow}  Level ${level.level} (${level.name}): ${s.passed}/${s.total} passed, ` +
                `${s.failed} failed, ${s.warned} warnings, ${s.skipped} skipped${this.c.reset}`);
        }
        this.currentLevel = null;
    }

    suite(title) {
        this.currentSuite = title;
        this.out(`\n${this.c.magenta}${this.c.bold}${title}${this.c.reset}`);
    }

    // ---------- recording ----------

    record(spec) {
        const { c } = this;
        const level = this.currentLevel ? this.currentLevel.level : 0;
        this.levelStepCounter++;
        const step = {
            step: this.steps.length + 1,
            id: `L${level}.S${String(this.levelStepCounter).padStart(3, '0')}`,
            level,
            levelStep: this.levelStepCounter,
            suite: this.currentSuite,
            category: spec.category,
            description: spec.description,
            status: spec.status,
            critical: Boolean(spec.critical),
            durationMs: spec.durationMs === undefined ? 0 : spec.durationMs,
            method: spec.method === undefined ? null : spec.method,
            endpoint: spec.endpoint === undefined ? null : spec.endpoint,
            httpStatus: spec.httpStatus === undefined ? null : spec.httpStatus,
            details: short(spec.details, 600)
        };
        this.steps.push(step);
        if (this.currentLevel) this.currentLevel.steps.push(step);

        if (level === 4) {
            if (step.status !== 'pass') {
                const color = step.status === 'fail' ? c.red : c.yellow;
                this.out(`${color}  [${step.status.toUpperCase()}] ${step.description}${c.reset}`);
                if (step.details) this.out(`${color}         ${short(step.details, 300)}${c.reset}`);
            }
            return step;
        }

        const tags = {
            pass: `${c.green}PASS`,
            fail: `${c.red}FAIL`,
            warn: `${c.yellow}WARN`,
            skip: `${c.yellow}SKIP`
        };
        this.out(`${c.blue}#${String(step.step).padStart(4, '0')} ${step.description.padEnd(78)}${c.reset}` +
            `[${tags[step.status]}${c.reset}] ${c.cyan}${String(step.durationMs).padStart(5)} ms${c.reset}`);
        if (step.details && (step.status !== 'pass' || this.opts.verbose)) {
            const color = step.status === 'fail' ? c.red : (step.status === 'pass' ? c.green : c.yellow);
            this.out(`${color}        ${short(step.details, 300)}${c.reset}`);
        }
        return step;
    }

    async check(description, category, critical, fn) {
        const started = Date.now();
        let result;
        try {
            result = await fn();
        } catch (error) {
            result = fail(`Exception: ${error && error.message ? error.message : error}`);
        }
        if (result === true) {
            result = pass();
        } else if (result === false || result === null || result === undefined) {
            result = fail('check returned false');
        }
        const step = this.record({
            description,
            category,
            critical,
            durationMs: Date.now() - started,
            ...result
        });
        return step.status === 'pass';
    }

    verifyResponse(response, expectedPattern, successOnly, strict = false) {
        if (!response || response.statusCode === 0) return false;
        if (successOnly) {
            const ok = response.statusCode >= 200 && response.statusCode < 500 &&
                response.body.includes('"success":');
            if (!ok) return false;
            if (strict && expectedPattern && !response.body.includes(expectedPattern)) return false;
            return true;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) return false;
        if (expectedPattern && !response.body.includes(expectedPattern)) return false;
        return true;
    }

    async http(spec) {
        const body = (spec.body !== undefined && spec.body !== null &&
            typeof spec.body === 'object' && !Buffer.isBuffer(spec.body))
            ? JSON.stringify(spec.body)
            : spec.body;
        if (spec.track) this.createdDbs.add(spec.track);

        this.vlog(`HTTP Request: ${spec.method} ${short(spec.path, 200)}`);
        if (body !== undefined && body !== null) this.vlog(`Request body: ${short(String(body), 300)}`);

        const response = await this.client.request(
            spec.method, spec.path, body === undefined ? null : body,
            spec.contentType === undefined ? 'application/json' : spec.contentType,
            spec.requestExtra || {}
        );
        this.vlog(`Response: status=${response.statusCode}, body=${short(response.body, 300)}`);

        const ok = this.verifyResponse(response, spec.expect, Boolean(spec.successOnly), Boolean(spec.strict));
        const details = ok
            ? `HTTP ${response.statusCode}`
            : `Expected ${spec.successOnly ? 'a "success" field' : 'HTTP 2xx'}` +
              `${spec.expect ? ` and pattern ${spec.expect}` : ''}; got HTTP ${response.statusCode}` +
              `${response.error ? ` (error: ${response.error})` : ''}, body: ${short(response.body, 200)}`;

        const step = this.record({
            description: spec.description,
            category: spec.category,
            critical: spec.critical,
            status: ok ? 'pass' : 'fail',
            durationMs: response.durationMs,
            method: spec.method,
            endpoint: short(spec.path, 200),
            httpStatus: response.statusCode,
            details
        });
        return { ok, resp: response, json: parseJson(response.body), step };
    }

    setupFailure(description, category = SMOKE) {
        return this.record({
            description: `Setup failed: ${description}`,
            category,
            critical: true,
            status: 'fail',
            details: 'Could not create the test database/collection required by this suite'
        });
    }

    // ---------- silent helpers (setup / verification, not recorded as steps) ----------

    uniq(prefix) {
        this.uniqCounter++;
        return `${prefix}_${this.runId}_${this.uniqCounter}`;
    }

    track(name) {
        this.createdDbs.add(name);
    }

    instancesPath(database, collection, query) {
        const base = `/api/databases/${database}/collections/${collection}/instances`;
        return (query !== undefined && query !== null && query !== '')
            ? `${base}?query=${encodeURIComponent(query)}`
            : base;
    }

    async createDb(prefix) {
        const name = this.uniq(prefix);
        this.createdDbs.add(name);
        const response = await this.client.request('POST', '/api/databases', JSON.stringify({ name }));
        const json = parseJson(response.body);
        return json && json.success === true ? name : null;
    }

    async createCollection(database, name, fields) {
        const response = await this.client.request(
            'POST', `/api/databases/${database}/collections`, JSON.stringify({ name, schema: fields })
        );
        const json = parseJson(response.body);
        return Boolean(json && json.success === true);
    }

    async insert(database, collection, document) {
        const body = typeof document === 'string' ? document : JSON.stringify(document);
        const response = await this.client.request('POST', this.instancesPath(database, collection), body);
        const json = parseJson(response.body);
        return {
            ok: Boolean(json && json.success === true),
            id: json && json.id ? json.id : null,
            resp: response,
            json
        };
    }

    async list(database, collection, query) {
        const response = await this.client.request('GET', this.instancesPath(database, collection, query));
        const json = parseJson(response.body);
        const instances = json && Array.isArray(json.instances) ? json.instances : null;
        return {
            ok: Boolean(json && json.success === true && instances),
            instances: instances || [],
            parsed: instances !== null,
            resp: response,
            json
        };
    }

    async listDatabases() {
        const response = await this.client.request('GET', '/api/databases');
        const json = parseJson(response.body);
        return json && Array.isArray(json.databases) ? json.databases : null;
    }

    async listCollections(database) {
        const response = await this.client.request('GET', `/api/databases/${database}/collections`);
        const json = parseJson(response.body);
        return json && Array.isArray(json.collections) ? json.collections : null;
    }

    async getSchema(database, collection) {
        const response = await this.client.request('GET', `/api/databases/${database}/collections/${collection}/schema`);
        const json = parseJson(response.body);
        const fields = json && json.schema && Array.isArray(json.schema.fields) ? json.schema.fields : null;
        return { ok: Boolean(json && json.success === true && fields), fields: fields || [], json, resp: response };
    }

    async deleteDatabase(name) {
        const response = await this.client.request('DELETE', `/api/databases/${name}`);
        const json = parseJson(response.body);
        return Boolean(json && json.success === true);
    }

    // ---------- file-level helpers (only when the data directory is local) ----------

    dataFilePath(database, collection) {
        return path.join(this.opts.baseDir, database, collection, 'data.sydb');
    }

    fileStructure(database, collection) {
        if (!this.fileChecks) return null;
        const dir = path.join(this.opts.baseDir, database, collection);
        return {
            dir,
            exists: fs.existsSync(dir),
            schema: fs.existsSync(path.join(dir, 'schema.txt')),
            data: fs.existsSync(path.join(dir, 'data.sydb'))
        };
    }

    readHeader(database, collection) {
        const filePath = this.dataFilePath(database, collection);
        try {
            const fd = fs.openSync(filePath, 'r');
            const buffer = Buffer.alloc(FILE_HEADER_SIZE);
            const bytesRead = fs.readSync(fd, buffer, 0, FILE_HEADER_SIZE, 0);
            fs.closeSync(fd);
            if (bytesRead < FILE_HEADER_SIZE) return null;
            return {
                magic: buffer.readUInt32LE(0),
                magicBytes: buffer.subarray(0, 4).toString('hex'),
                version: buffer.readUInt32LE(4),
                recordCount: Number(buffer.readBigUInt64LE(8)),
                fileSize: Number(buffer.readBigUInt64LE(16)),
                freeOffset: Number(buffer.readBigUInt64LE(24)),
                actualSize: fs.statSync(filePath).size
            };
        } catch (error) {
            return null;
        }
    }

    createdSinceStart(targetPath) {
        try {
            return fs.statSync(targetPath).mtimeMs >= this.startedAtMs - 1000;
        } catch (error) {
            return false;
        }
    }

    // ---------- server type detection (C or Node.js), same source used by --monit ----------

    async detectServerType() {
        const info = {
            type: 'UNKNOWN',
            label: serverTypeLabel('UNKNOWN'),
            runtime: null,
            pid: null,
            platform: null,
            source: 'GET /api/metrics/instance'
        };

        try {
            const response = await this.client.request('GET', '/api/metrics/instance');
            const json = parseJson(response.body);
            const instance = json && json.success === true && json.instance ? json.instance : null;
            if (instance) {
                const runtime = String(instance.node_version === undefined || instance.node_version === null
                    ? '' : instance.node_version);
                if (runtime === 'native-c') {
                    info.type = 'C';
                } else if (/^v?\d+\.\d+/.test(runtime)) {
                    info.type = 'NODEJS';
                }
                info.runtime = runtime || null;
                info.pid = instance.pid === undefined ? null : instance.pid;
                info.platform = instance.platform === undefined ? null : instance.platform;
            }
        } catch (error) {
            // keep UNKNOWN
        }

        if (this.opts.redis) {
            info.type = 'REDIS';
            info.source = 'INFO server (Redis)';
        } else if (info.type === 'UNKNOWN' && this.server.managed) {
            // The managed server is always started with: node JS_SyDB.js --server
            info.type = 'NODEJS';
            info.runtime = process.version;
            info.source = 'managed server (node JS_SyDB.js)';
        }

        info.label = serverTypeLabel(info.type);
        this.serverInfo = info;

        const { c } = this;
        const color = serverTypeColor(c, info.type);
        this.out(`${c.bold}Server type: ${color}${info.label}${c.reset}` +
            `${info.runtime ? `  [runtime: ${info.runtime}${info.pid !== null ? `, pid ${info.pid}` : ''}]` : ''}`);
        if (info.type === 'UNKNOWN') {
            this.out(`${c.yellow}WARNING: could not identify whether the server is C or Node.js ` +
                `(/api/metrics/instance unavailable - restart the server with a version that has --monit support)${c.reset}`);
        }
        return info;
    }

    // ---------- server preparation / cleanup ----------

    async prepareServer() {
        const { opts, c } = this;
        this.out('Testing server connectivity...');

        if (await this.server.isReachable()) {
            this.server.managed = false;
            this.fileChecks = Boolean(!opts.redis && opts.baseDirExplicit && fs.existsSync(opts.baseDir));
            this.out(`${c.green}Server is responsive at ${opts.url} (external server: crash/restart tests will be skipped` +
                `${this.fileChecks ? '' : ', file-level checks will be skipped'})${c.reset}`);
            return true;
        }

        if (!opts.managed) {
            this.fatalError = opts.redis
                ? `Cannot connect to a Redis server at ${opts.url}. ` +
                  `Start it with: redis-server --port ${opts.port}  ` +
                  `(or pass --url=redis://HOST:PORT / --port=N, or --managed to let the test start its own redis-server)`
                : `Cannot connect to a SyDB server at ${opts.url}. ` +
                  `Start it with: node JS_SyDB.js --server ${opts.port}  ` +
                  `(or pass --url=URL / --port=N, or --managed to let the test start its own server)`;
            this.out(`${c.red}ERROR: ${this.fatalError}${c.reset}`);
            return false;
        }

        const localHosts = ['localhost', '127.0.0.1', '::1', '[::1]'];
        if (!localHosts.includes(opts.host)) {
            this.fatalError = `Cannot connect to remote server at ${opts.url}`;
            this.out(`${c.red}ERROR: ${this.fatalError}${c.reset}`);
            return false;
        }

        this.out(`${c.yellow}No server at ${opts.url}. Starting a managed ${opts.redis ? 'Redis' : 'SyDB'} server ` +
            `(${opts.redis ? opts.redisBin : opts.sydbPath}) ` +
            `with base dir ${opts.baseDir}...${c.reset}`);

        if (!opts.redis && !fs.existsSync(opts.sydbPath)) {
            this.fatalError = `JS_SyDB.js not found at ${opts.sydbPath} (use --sydb=PATH)`;
            this.out(`${c.red}ERROR: ${this.fatalError}${c.reset}`);
            return false;
        }

        if (path.basename(opts.baseDir).startsWith('sydb_test')) {
            try {
                fs.rmSync(opts.baseDir, { recursive: true, force: true });
            } catch (error) {
                // ignore
            }
        }

        this.server.managed = true;
        const started = await this.server.start();
        if (!started) {
            this.server.managed = false;
            this.fatalError = opts.redis
                ? 'Managed Redis server failed to start (is redis-server installed? use --redis-bin=PATH)'
                : 'Managed SyDB server failed to start';
            this.out(`${c.red}ERROR: ${this.fatalError}${c.reset}`);
            return false;
        }
        this.fileChecks = !opts.redis;
        this.out(`${c.green}Managed server started on port ${opts.port}${c.reset}`);
        return true;
    }

    async cleanupTestDatabases() {
        this.out('Cleaning up previous test databases...');
        const databases = await this.listDatabases();
        if (!databases) return 0;
        let removed = 0;
        for (const name of databases) {
            if (TEST_DB_REGEX.test(name)) {
                await this.deleteDatabase(name);
                removed++;
            }
        }
        this.vlog(`Removed ${removed} previous test database(s)`);
        return removed;
    }

    async cleanupCreatedDatabases() {
        if (this.opts.keep) return 0;
        let removed = 0;
        for (const name of this.createdDbs) {
            try {
                await this.deleteDatabase(name);
                removed++;
            } catch (error) {
                // ignore
            }
        }
        return removed;
    }

    // ---------- main execution ----------

    async execute(levels) {
        const { opts, c } = this;
        const onSignal = async () => {
            await this.server.kill();
            process.exit(130);
        };
        const onExit = () => {
            if (this.server.child) {
                try {
                    this.server.child.kill('SIGKILL');
                } catch (error) {
                    // ignore
                }
            }
        };
        process.once('SIGINT', onSignal);
        process.once('exit', onExit);

        this.banner(opts.reqs ? 'SYDB THROUGHPUT TEST (requests per second)' : 'SYDB 100% API TEST SUITE', opts.reqs ? [
            `Server URL:  ${opts.url}`,
            `Per phase:   ${opts.reqsDuration}s`,
            `Workers:     ${opts.reqsWorkers} concurrent`,
            `Steps:       ${opts.reqsSteps ? opts.reqsSteps.join(', ') : 'all (1-4)'}`,
            `Result file: ${opts.output ? (opts.outputFile || '(auto-named .txt in current directory)') : 'disabled'}`
        ] : [
            `Server URL:  ${opts.url}`,
            `Levels:      ${levels.map((l) => `${l} (${LEVEL_NAMES[l]})`).join(' -> ')}`,
            `Verbose:     ${opts.verbose ? 'Yes' : 'No'}`,
            `Log file:    ${opts.log ? (opts.logFile || '(auto-named JSON in current directory)') : 'disabled'}`
        ]);

        const ready = await this.prepareServer();
        if (!ready) {
            this.record({
                description: `Server connectivity at ${opts.url}`,
                category: SMOKE,
                critical: true,
                status: 'fail',
                details: this.fatalError || 'SyDB server is not reachable'
            });
        }
        if (ready) {
            await this.detectServerType();
            await this.cleanupTestDatabases();
            for (const level of levels) {
                this.beginLevel(level);
                try {
                    await LEVEL_RUNNERS[level](this);
                } catch (error) {
                    this.record({
                        description: `Level ${level} aborted by unexpected error`,
                        category: SMOKE,
                        critical: true,
                        status: 'fail',
                        details: error && error.stack ? error.stack : String(error)
                    });
                }
                this.endLevel();
            }
            this.out('\nCleaning up test databases created by this run...');
            if (!this.server.child && this.server.managed) await this.server.start();
            const removed = await this.cleanupCreatedDatabases();
            this.vlog(`Removed ${removed} database(s)`);
        }

        if (this.server.startedByTest && this.server.child) {
            this.out('Stopping managed SyDB server...');
            await this.server.stop();
            this.out(`${c.green}Server stopped${c.reset}`);
            if (!opts.keep && path.basename(opts.baseDir).startsWith('sydb_test')) {
                try {
                    fs.rmSync(opts.baseDir, { recursive: true, force: true });
                } catch (error) {
                    // ignore
                }
            }
        }

        process.removeListener('SIGINT', onSignal);
        process.removeListener('exit', onExit);

        if (this.client.close) this.client.close();

        const report = this.buildReport(levels);
        if (this.throughput) report.throughput = this.throughput;
        if (opts.log) this.writeLog(report);
        if (opts.output) this.writeOutput(report);
        this.printFinalResults(report);
        return report;
    }

    buildReport(levels) {
        const summary = summarizeSteps(this.steps);
        const verdict = computeVerdict(summary);
        const finishedAt = new Date().toISOString();

        const categories = {};
        for (const step of this.steps) {
            const label = CATEGORY_LABELS[step.category] || step.category;
            if (!categories[label]) categories[label] = { total: 0, passed: 0, failed: 0, warned: 0, skipped: 0 };
            const entry = categories[label];
            entry.total++;
            if (step.status === 'pass') entry.passed++;
            else if (step.status === 'fail') entry.failed++;
            else if (step.status === 'warn') entry.warned++;
            else entry.skipped++;
        }

        return {
            tool: { name: TOOL_NAME, version: TOOL_VERSION },
            run: {
                startedAt: this.startedAtIso,
                finishedAt,
                durationMs: Date.now() - this.startedAtMs,
                nodeVersion: process.version,
                platform: process.platform,
                levelsRun: levels,
                serverUrl: this.opts.url,
                serverMode: this.server.managed ? 'managed' : 'external',
                serverType: this.serverInfo ? this.serverInfo.type : 'UNKNOWN',
                serverImplementation: this.serverInfo ? this.serverInfo.label : serverTypeLabel('UNKNOWN'),
                serverRuntime: this.serverInfo ? this.serverInfo.runtime : null,
                serverPid: this.serverInfo ? this.serverInfo.pid : null,
                serverPlatform: this.serverInfo ? this.serverInfo.platform : null,
                baseDir: this.fileChecks ? this.opts.baseDir : null,
                fileLevelChecks: this.fileChecks,
                longRunDurationSeconds: this.opts.longDuration,
                verbose: this.opts.verbose,
                fatalError: this.fatalError,
                logFile: null
            },
            summary: {
                totalSteps: summary.total,
                passed: summary.passed,
                failed: summary.failed,
                warned: summary.warned,
                skipped: summary.skipped,
                criticalFailures: summary.criticalFailures,
                passRatePercent: verdict.passRate,
                passRateNote: 'passed / (total - skipped)',
                verdict: verdict.verdict,
                exitCode: verdict.exitCode,
                categories,
                levels: this.levelReports.map((l) => ({
                    level: l.level,
                    name: l.name,
                    durationMs: l.durationMs,
                    ...l.summary
                }))
            },
            levels: this.levelReports.map((l) => ({
                level: l.level,
                name: l.name,
                startedAt: l.startedAt,
                finishedAt: l.finishedAt,
                durationMs: l.durationMs,
                summary: l.summary,
                steps: l.steps
            }))
        };
    }

    writeLog(report) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = this.opts.logFile || path.join(process.cwd(), `sydb_api_test_log_${stamp}.json`);
        try {
            report.run.logFile = target;
            fs.writeFileSync(target, JSON.stringify(report, null, 2), 'utf8');
            this.out(`${this.c.green}JSON log written to ${target}${this.c.reset}`);
        } catch (error) {
            report.run.logFile = null;
            this.out(`${this.c.red}Failed to write JSON log to ${target}: ${error.message}${this.c.reset}`);
        }
    }

    writeOutput(report) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const target = this.opts.outputFile || path.join(process.cwd(), `sydb_api_test_result_${stamp}.txt`);
        const s = report.summary;
        const lines = [];
        lines.push('SYDB 100% API TEST SUITE - RESULT');
        lines.push('='.repeat(70));
        lines.push(`Tool:        ${report.tool.name} v${report.tool.version}`);
        lines.push(`Started:     ${report.run.startedAt}`);
        lines.push(`Finished:    ${report.run.finishedAt}`);
        lines.push(`Duration:    ${report.run.durationMs} ms`);
        lines.push(`Server URL:  ${report.run.serverUrl} (${report.run.serverMode})`);
        lines.push(`Server type: ${report.run.serverType} - ${report.run.serverImplementation}` +
            `${report.run.serverRuntime ? ` [runtime: ${report.run.serverRuntime}]` : ''}`);
        lines.push(`Levels:      ${report.run.levelsRun.join(', ')}`);
        if (report.run.fatalError) lines.push(`Fatal error: ${report.run.fatalError}`);
        lines.push('');

        let lastLevel = null;
        for (const step of this.steps) {
            if (step.level !== lastLevel) {
                if (lastLevel !== null) lines.push('');
                lastLevel = step.level;
                lines.push(step.level > 0 ? `LEVEL ${step.level} - ${LEVEL_NAMES[step.level]}` : 'PRE-RUN');
                lines.push('-'.repeat(70));
            }
            lines.push(`#${String(step.step).padStart(4, '0')} [${step.status.toUpperCase()}] ${step.id} ` +
                `${step.description} (${step.durationMs} ms)`);
            if (step.details && step.status !== 'pass') lines.push(`        ${step.details}`);
        }

        lines.push('');
        lines.push('='.repeat(70));
        lines.push('FINAL TEST RESULTS');
        lines.push('='.repeat(70));
        lines.push(`Total Steps:       ${s.totalSteps}`);
        lines.push(`Passed:            ${s.passed}`);
        lines.push(`Failed:            ${s.failed}`);
        lines.push(`Warnings:          ${s.warned}`);
        lines.push(`Skipped:           ${s.skipped}`);
        lines.push(`Critical Failures: ${s.criticalFailures}`);
        lines.push(`Pass rate:         ${s.passRatePercent}% (passed / executed)`);
        lines.push('');
        lines.push('Level Breakdown:');
        for (const level of s.levels) {
            lines.push(`  Level ${level.level} ${level.name.padEnd(14)}: ${level.passed}/${level.total} passed, ` +
                `${level.failed} failed, ${level.warned} warn, ${level.skipped} skip (${level.durationMs} ms)`);
        }
        lines.push('');
        lines.push('Category Breakdown:');
        for (const [label, entry] of Object.entries(s.categories)) {
            const executed = entry.total - entry.skipped;
            const pct = executed > 0 ? (entry.passed / executed) * 100 : 0;
            lines.push(`  ${label.padEnd(20)}: ${String(entry.passed).padStart(3)}/${String(entry.total).padEnd(3)} ` +
                `(${pct.toFixed(0).padStart(3)}%)`);
        }
        lines.push('');
        if (this.throughput) {
            lines.push('THROUGHPUT RESULTS');
            lines.push('-'.repeat(70));
            for (const line of throughputTableLines(this.throughput, true)) lines.push(line);
            lines.push('');
        }
        lines.push(`VERDICT: ${s.verdict}`);
        lines.push(`EXIT CODE: ${s.exitCode}`);
        lines.push('');

        try {
            fs.writeFileSync(target, lines.join('\n'), 'utf8');
            report.run.outputFile = target;
            this.out(`${this.c.green}Test result file written to ${target}${this.c.reset}`);
        } catch (error) {
            report.run.outputFile = null;
            this.out(`${this.c.red}Failed to write test result file to ${target}: ${error.message}${this.c.reset}`);
        }
    }

    printFinalResults(report) {
        const { c } = this;
        const s = report.summary;
        if (this.opts.reqs) {
            const color = s.verdict === 'PASS' ? c.green : (s.verdict === 'PASS_WITH_WARNINGS' ? c.yellow : c.red);
            this.out('');
            this.out(`${c.cyan}${c.bold}  RESULT - requests per second the database processed${c.reset}`);
            for (const line of throughputSummaryTable(this, this.throughput)) this.out(`  ${line}`);
            this.out(`${c.cyan}  REQ/S = successful requests completed per second (average of each phase)${c.reset}`);
            this.out('');
            this.out(`  Server:   ${serverTypeColor(c, report.run.serverType)}${c.bold}${report.run.serverType}${c.reset} ` +
                `(${report.run.serverImplementation})`);
            if (report.run.fatalError) this.out(`${c.red}  Fatal:    ${report.run.fatalError}${c.reset}`);
            this.out(`  Duration: ${c.cyan}${report.run.durationMs} ms${c.reset}    ` +
                `Verdict: ${color}${c.bold}${s.verdict.replace(/_/g, ' ')}${c.reset}\n`);
            return;
        }
        this.out('');
        this.out(`${c.cyan}${c.bold}===============================================${c.reset}`);
        this.out(`${c.cyan}${c.bold}           FINAL TEST RESULTS${c.reset}`);
        this.out(`${c.cyan}${c.bold}===============================================${c.reset}`);
        this.out(`Total Steps:       ${s.totalSteps}`);
        this.out(`Passed:            ${c.green}${s.passed}${c.reset}`);
        this.out(`Failed:            ${c.red}${s.failed}${c.reset}`);
        this.out(`Warnings:          ${c.yellow}${s.warned}${c.reset}`);
        this.out(`Skipped:           ${c.yellow}${s.skipped}${c.reset}`);
        this.out(`Critical Failures: ${c.red}${s.criticalFailures}${c.reset}`);
        this.out(`Pass rate:         ${s.passRatePercent}% (passed / executed)`);
        this.out(`Total Duration:    ${c.cyan}${report.run.durationMs} ms${c.reset}`);
        this.out(`Server Type:       ${serverTypeColor(c, report.run.serverType)}${c.bold}${report.run.serverType}${c.reset} ` +
            `(${report.run.serverImplementation})`);

        this.out(`\n${c.bold}Level Breakdown:${c.reset}`);
        this.out('------------------------------------------------');
        for (const level of s.levels) {
            this.out(`Level ${level.level} ${level.name.padEnd(14)}: ${level.passed}/${level.total} passed, ` +
                `${level.failed} failed, ${level.warned} warn, ${level.skipped} skip (${level.durationMs} ms)`);
        }

        this.out(`\n${c.bold}Category Breakdown:${c.reset}`);
        this.out('------------------------------------------------');
        for (const [label, entry] of Object.entries(s.categories)) {
            const executed = entry.total - entry.skipped;
            const pct = executed > 0 ? (entry.passed / executed) * 100 : 0;
            const color = pct >= 90 ? c.green : (pct >= 70 ? c.yellow : c.red);
            this.out(`${label.padEnd(20)}: ${color}${String(entry.passed).padStart(3)}/${String(entry.total).padEnd(3)} ` +
                `(${pct.toFixed(0).padStart(3)}%)${c.reset}`);
        }

        this.out(`${c.cyan}${c.bold}===============================================${c.reset}`);
        this.out(`\n${c.bold}VERDICT: ${c.reset}`);
        if (s.verdict === 'PASS') {
            this.out(`${c.green}PASS - All critical tests passed${c.reset}`);
        } else if (s.verdict === 'PASS_WITH_WARNINGS') {
            this.out(`${c.yellow}PASS WITH WARNINGS - Some non-critical tests failed or warned${c.reset}`);
        } else {
            this.out(`${c.red}FAIL - Critical failures detected or pass rate too low${c.reset}`);
            if (report.run.fatalError) this.out(`${c.red}  Fatal: ${report.run.fatalError}${c.reset}`);
            const failedCategories = Object.entries(s.categories).filter(([, entry]) => entry.failed > 0);
            for (const [label, entry] of failedCategories) {
                this.out(`${c.red}  - ${label}: ${entry.failed} failed step(s)${c.reset}`);
            }
        }
        this.out(`${c.cyan}${c.bold}===============================================${c.reset}\n`);
    }
}

// ==================== LEVEL 1 SUITES (STANDARD) ====================

async function suiteSmokeHttp(t) {
    t.suite('SMOKE TESTS - Basic HTTP API');

    await t.check('Server connectivity test', SMOKE, true, async () => {
        const response = await t.client.request('GET', '/api/databases');
        const extra = { method: 'GET', endpoint: '/api/databases', httpStatus: response.statusCode };
        return response.statusCode === 200 && response.body.includes('"success":true')
            ? pass(`HTTP ${response.statusCode}`, extra)
            : fail(`SyDB server did not answer correctly: HTTP ${response.statusCode}` +
                `${response.error ? ` (${response.error})` : ''}`, extra);
    });

    await t.http({
        description: 'GET /api/databases', method: 'GET', path: '/api/databases',
        expect: '"success":true', successOnly: true, category: SMOKE, critical: true
    });

    const name = t.uniq('smoke_test');
    await t.http({
        description: 'POST /api/databases - Create database', method: 'POST', path: '/api/databases',
        body: { name }, expect: '"success":true', category: SMOKE, critical: true, track: name
    });

    await t.check('Verify created smoke database is listed', SMOKE, true, async () => {
        const databases = await t.listDatabases();
        return databases && databases.includes(name)
            ? pass(`${name} listed`)
            : fail(`${name} not found in database list`);
    });
}

async function suiteSmokeApi(t) {
    t.suite('SMOKE TESTS - Basic Functionality (API equivalents of the CLI smoke tests)');

    const db1 = t.uniq('testdb');
    const db2 = t.uniq('testdb2');
    const usersFields = [F('name', 'string', true), F('age', 'int'), F('email', 'string')];
    const productsFields = [F('name', 'string', true), F('price', 'float')];

    await t.http({
        description: "Create database 'testdb'", method: 'POST', path: '/api/databases',
        body: { name: db1 }, expect: '"success":true', category: SMOKE, critical: true, track: db1
    });
    await t.check("Verify database 'testdb' exists and is valid", SMOKE, true, async () => {
        const databases = await t.listDatabases();
        return databases && databases.includes(db1) ? pass(`${db1} exists`) : fail(`${db1} missing`);
    });

    await t.http({
        description: "Create database 'testdb2'", method: 'POST', path: '/api/databases',
        body: { name: db2 }, expect: '"success":true', category: SMOKE, critical: true, track: db2
    });
    await t.check("Verify database 'testdb2' exists and is valid", SMOKE, true, async () => {
        const databases = await t.listDatabases();
        return databases && databases.includes(db2) ? pass(`${db2} exists`) : fail(`${db2} missing`);
    });

    await t.check('List databases and verify both exist', SMOKE, true, async () => {
        const databases = await t.listDatabases();
        if (!databases) return fail('Could not list databases');
        const count = [db1, db2].filter((name) => databases.includes(name)).length;
        return count === 2 ? pass('Both databases listed') : fail(`Only ${count}/2 databases listed`);
    });

    await t.http({
        description: "Create 'users' collection with schema", method: 'POST',
        path: `/api/databases/${db1}/collections`, body: { name: 'users', schema: usersFields },
        expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check("Verify 'users' collection structure (schema + data file)", SMOKE, true, async () => {
        const collections = await t.listCollections(db1);
        if (!collections || !collections.includes('users')) return fail('users collection not listed');
        const schema = await t.getSchema(db1, 'users');
        if (!schema.ok) return fail('users schema not retrievable');
        const structure = t.fileStructure(db1, 'users');
        if (structure && !(structure.exists && structure.schema && structure.data)) {
            return fail(`Missing files: ${JSON.stringify(structure)}`);
        }
        return pass(structure ? 'API and file structure valid (schema.txt + data.sydb)' : 'API structure valid');
    });

    await t.http({
        description: "Create 'products' collection", method: 'POST',
        path: `/api/databases/${db1}/collections`, body: { name: 'products', schema: productsFields },
        expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check("Verify 'products' collection structure", SMOKE, true, async () => {
        const collections = await t.listCollections(db1);
        if (!collections || !collections.includes('products')) return fail('products collection not listed');
        const structure = t.fileStructure(db1, 'products');
        if (structure && !(structure.schema)) return fail('schema.txt missing');
        return pass('products collection present');
    });

    await t.check('View users schema and verify output format', SMOKE, true, async () => {
        const schema = await t.getSchema(db1, 'users');
        if (!schema.ok) return fail('Could not read schema');
        const names = schema.fields.map((f) => f.name).join(',');
        const types = schema.fields.map((f) => f.type).join(',');
        const required = schema.fields.map((f) => f.required).join(',');
        const shapeOk = schema.fields.every((f) =>
            'name' in f && 'type' in f && 'required' in f && 'indexed' in f);
        if (!shapeOk) return fail('Schema fields missing name/type/required/indexed');
        if (names !== 'name,age,email' || types !== 'string,int,string' || required !== 'true,false,false') {
            return fail(`Unexpected schema: ${names} / ${types} / ${required}`);
        }
        return pass('Fields name:string:required, age:int, email:string');
    });

    await t.check('Insert user record and verify by counting instances', SMOKE, true, async () => {
        const result = await t.insert(db1, 'users', { name: 'John Doe', age: 30, email: 'john@test.com' });
        if (!result.ok) return fail(`Insert failed: ${short(result.resp.body, 150)}`);
        const listed = await t.list(db1, 'users');
        return listed.instances.length === 1 ? pass('1 instance') : fail(`Expected 1 instance, got ${listed.instances.length}`);
    });

    await t.check('Insert second user and verify total count', SMOKE, true, async () => {
        const result = await t.insert(db1, 'users', { name: 'Jane Smith', age: 25, email: 'jane@test.com' });
        if (!result.ok) return fail(`Insert failed: ${short(result.resp.body, 150)}`);
        const listed = await t.list(db1, 'users');
        return listed.instances.length === 2 ? pass('2 instances') : fail(`Expected 2 instances, got ${listed.instances.length}`);
    });

    await t.check('Insert product record and verify creation', SMOKE, true, async () => {
        const result = await t.insert(db1, 'products', { name: 'Test Product', price: 19.99 });
        if (!result.ok) return fail(`Insert failed: ${short(result.resp.body, 150)}`);
        const listed = await t.list(db1, 'products');
        const matches = listed.instances.filter((i) => i.name === 'Test Product').length;
        return matches === 1 ? pass('Test Product found once') : fail(`Expected 1 Test Product, got ${matches}`);
    });

    await t.check('Query users by age and verify exact match', SMOKE, true, async () => {
        const listed = await t.list(db1, 'users', 'age:30');
        const matches = listed.instances.filter((i) => i.name === 'John Doe').length;
        return listed.ok && matches === 1 && listed.instances.length === 1
            ? pass('Only John Doe matched')
            : fail(`Unexpected result: ${short(listed.resp.body, 200)}`);
    });

    await t.check('Query products by name and verify result', SMOKE, true, async () => {
        const listed = await t.list(db1, 'products', 'name:Test Product');
        const matches = listed.instances.filter((i) => i.name === 'Test Product').length;
        return listed.ok && matches === 1 ? pass('Test Product matched') : fail(`Unexpected result: ${short(listed.resp.body, 200)}`);
    });

    await t.check('Query with non-existent condition returns empty', SMOKE, true, async () => {
        const listed = await t.list(db1, 'users', 'age:999');
        return listed.ok && listed.instances.length === 0 ? pass('Empty result') : fail(`Got ${listed.instances.length} instances`);
    });

    await t.check('List collections in testdb and verify count', SMOKE, true, async () => {
        const collections = await t.listCollections(db1);
        if (!collections) return fail('Could not list collections');
        const count = ['users', 'products'].filter((name) => collections.includes(name)).length;
        return count === 2 ? pass('users and products listed') : fail(`Only ${count}/2 collections listed`);
    });

    await t.check('List users and verify record count', SMOKE, true, async () => {
        const listed = await t.list(db1, 'users');
        return listed.instances.length === 2 ? pass('2 records') : fail(`Expected 2 records, got ${listed.instances.length}`);
    });

    await t.check('Verify UUID format in inserted records', SMOKE, true, async () => {
        const listed = await t.list(db1, 'users');
        if (listed.instances.length === 0) return fail('No records');
        const first = listed.instances[0];
        if (!UUID_REGEX.test(String(first._id))) return fail(`Invalid UUID: ${first._id}`);
        if (typeof first._created_at !== 'number') return fail('_created_at is not numeric');
        return pass(`_id ${first._id}`);
    });

    // test_sydb.c - comprehensive structure verification
    await t.check('Structure verification: testdb database', SMOKE, true, async () => {
        const databases = await t.listDatabases();
        if (!databases || !databases.includes(db1)) return fail('testdb missing');
        if (t.fileChecks && !fs.statSync(path.join(t.opts.baseDir, db1)).isDirectory()) return fail('not a directory');
        return pass('Database directory exists and is valid');
    });
    await t.check('Structure verification: testdb/users collection', SMOKE, true, async () => {
        const structure = t.fileStructure(db1, 'users');
        const collections = await t.listCollections(db1);
        if (!collections || !collections.includes('users')) return fail('users missing');
        if (structure && !(structure.schema && structure.data)) return fail(`Missing files ${JSON.stringify(structure)}`);
        return pass('Collection structure is valid');
    });
    await t.check('Structure verification: testdb/products collection', SMOKE, true, async () => {
        const structure = t.fileStructure(db1, 'products');
        const collections = await t.listCollections(db1);
        if (!collections || !collections.includes('products')) return fail('products missing');
        if (structure && !(structure.schema && structure.data)) return fail(`Missing files ${JSON.stringify(structure)}`);
        return pass('Collection structure is valid');
    });
    await t.check('Structure verification: users schema content', SMOKE, true, async () => {
        const schema = await t.getSchema(db1, 'users');
        return schema.ok && schema.fields.some((f) => f.name === 'name')
            ? pass('Schema content is valid')
            : fail('Schema content invalid');
    });
    await t.check('Structure verification: testdb2 database', SMOKE, true, async () => {
        const databases = await t.listDatabases();
        return databases && databases.includes(db2) ? pass('Database directory exists and is valid') : fail('testdb2 missing');
    });
}

async function suiteHttpDatabases(t) {
    t.suite('HTTP API DATABASE TESTS');
    const db1 = t.uniq('testdb');
    const db2 = t.uniq('testdb2');

    await t.http({
        description: 'GET /api/databases - List databases', method: 'GET', path: '/api/databases',
        expect: '"success":true', successOnly: true, category: SMOKE, critical: true
    });
    await t.http({
        description: 'POST /api/databases - Create database', method: 'POST', path: '/api/databases',
        body: { name: db1 }, expect: '"success":true', category: SMOKE, critical: true, track: db1
    });
    await t.http({
        description: 'POST /api/databases - Create second database', method: 'POST', path: '/api/databases',
        body: { name: db2 }, expect: '"success":true', category: SMOKE, critical: true, track: db2
    });
    await t.http({
        description: 'POST /api/databases - Prevent duplicate database', method: 'POST', path: '/api/databases',
        body: { name: db1 }, expect: '"success":false', successOnly: true, strict: true, category: SMOKE, critical: true
    });
    await t.http({
        description: 'DELETE /api/databases/{name} - Delete database', method: 'DELETE',
        path: `/api/databases/${db2}`, expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check('Verify deleted database is no longer listed', SMOKE, true, async () => {
        const databases = await t.listDatabases();
        if (!databases) return fail('Could not list databases');
        return !databases.includes(db2) && databases.includes(db1)
            ? pass('Deleted database removed, other database intact')
            : fail('Database list inconsistent after delete');
    });
}

async function suiteHttpCollections(t) {
    t.suite('HTTP API COLLECTION TESTS');
    const db = await t.createDb('testcolldb');
    if (!db) { t.setupFailure('collection tests'); return; }

    const listUrl = `/api/databases/${db}/collections`;
    const usersSchema = {
        name: 'users',
        schema: [F('name', 'string', true), F('age', 'int'), F('email', 'string')]
    };
    const productsSchema = { name: 'products', schema: [F('name', 'string', true), F('price', 'float')] };

    await t.http({
        description: 'GET /api/databases/{db}/collections - List empty collections', method: 'GET',
        path: listUrl, expect: '"collections":[]', category: SMOKE, critical: true
    });
    await t.http({
        description: 'POST /api/databases/{db}/collections - Create users collection', method: 'POST',
        path: listUrl, body: usersSchema, expect: '"success":true', category: SMOKE, critical: true
    });
    await t.http({
        description: 'POST /api/databases/{db}/collections - Create products collection', method: 'POST',
        path: listUrl, body: productsSchema, expect: '"success":true', category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/databases/{db}/collections - List created collections', method: 'GET',
        path: listUrl, expect: '"users"', category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/databases/{db}/collections/{coll}/schema - Get users schema', method: 'GET',
        path: `${listUrl}/users/schema`, expect: '"name"', category: SMOKE, critical: true
    });
    await t.http({
        description: 'DELETE /api/databases/{db}/collections/{coll} - Delete products collection', method: 'DELETE',
        path: `${listUrl}/products`, expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check('Verify deleted collection is no longer listed', SMOKE, true, async () => {
        const collections = await t.listCollections(db);
        if (!collections) return fail('Could not list collections');
        return !collections.includes('products') && collections.includes('users')
            ? pass('products removed, users intact')
            : fail(`Collections: ${collections.join(',')}`);
    });
}

async function suiteHttpInstances(t) {
    t.suite('HTTP API INSTANCE TESTS');
    const db = await t.createDb('testinstdb');
    if (!db) { t.setupFailure('instance tests'); return; }
    const ok = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int'), F('email', 'string')]);
    if (!ok) { t.setupFailure('instance tests (collection)'); return; }

    const instancesUrl = `/api/databases/${db}/collections/users/instances`;

    await t.http({
        description: 'GET /api/databases/{db}/collections/{coll}/instances - List empty instances', method: 'GET',
        path: instancesUrl, expect: '"instances":[]', category: SMOKE, critical: true
    });

    const first = await t.http({
        description: 'POST /api/databases/{db}/collections/{coll}/instances - Insert first user', method: 'POST',
        path: instancesUrl, body: { name: 'John Doe', age: 30, email: 'john@test.com' },
        expect: '"success":true', category: SMOKE, critical: true
    });
    const id1 = first.json && first.json.id ? first.json.id : null;

    await t.http({
        description: 'POST /api/databases/{db}/collections/{coll}/instances - Insert second user', method: 'POST',
        path: instancesUrl, body: { name: 'Jane Smith', age: 25, email: 'jane@test.com' },
        expect: '"success":true', category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/databases/{db}/collections/{coll}/instances - List users', method: 'GET',
        path: instancesUrl, expect: 'John Doe', category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/.../instances?query=age:30 - Query by age', method: 'GET',
        path: `${instancesUrl}?query=${encodeURIComponent('age:30')}`, expect: 'John Doe', category: SMOKE, critical: true
    });

    if (!id1) {
        t.record({
            description: 'PUT/DELETE instance steps', category: SMOKE, critical: true, status: 'fail',
            details: 'First insert did not return an instance id'
        });
        return;
    }

    await t.http({
        description: 'PUT /api/.../instances/{id} - Update user', method: 'PUT',
        path: `${instancesUrl}/${id1}`, body: { age: 35, email: 'john.updated@test.com' },
        expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check('Verify update persisted (query by _id)', SMOKE, true, async () => {
        const listed = await t.list(db, 'users', `_id:${id1}`);
        if (listed.instances.length !== 1) return fail(`Expected 1 instance, got ${listed.instances.length}`);
        const item = listed.instances[0];
        return item.age === 35 && item.email === 'john.updated@test.com' && item.name === 'John Doe'
            ? pass('age=35, email updated, name preserved')
            : fail(`Unexpected data: ${JSON.stringify(item)}`);
    });

    await t.http({
        description: 'DELETE /api/.../instances/{id} - Delete user', method: 'DELETE',
        path: `${instancesUrl}/${id1}`, expect: '"success":true', category: SMOKE, critical: true
    });
    await t.check('Verify delete persisted (instance gone, other user intact)', SMOKE, true, async () => {
        const gone = await t.list(db, 'users', `_id:${id1}`);
        const all = await t.list(db, 'users');
        return gone.instances.length === 0 && all.instances.length === 1
            ? pass('Deleted instance removed, 1 instance remains')
            : fail(`gone=${gone.instances.length}, total=${all.instances.length}`);
    });

    await t.http({
        description: 'PUT /api/.../instances/{unknown-id} - Update non-existent instance is well-formed', method: 'PUT',
        path: `${instancesUrl}/00000000-0000-0000-0000-000000000000`, body: { age: 1 },
        expect: '"success":', successOnly: true, category: SMOKE, critical: false
    });
    await t.http({
        description: 'DELETE /api/.../instances/{unknown-id} - Delete non-existent instance is well-formed', method: 'DELETE',
        path: `${instancesUrl}/00000000-0000-0000-0000-000000000000`,
        expect: '"success":', successOnly: true, category: SMOKE, critical: false
    });
    await t.check('Verify GET by instance id is not a routed endpoint (404)', SMOKE, false, async () => {
        const response = await t.client.request('GET', `${instancesUrl}/00000000-0000-0000-0000-000000000000`);
        return response.statusCode === 404
            ? pass('GET .../instances/{id} returns 404 (use ?query=_id:<id>)', { httpStatus: 404 })
            : warn(`Expected 404, got ${response.statusCode}`, { httpStatus: response.statusCode });
    });
}

async function suiteHttpCommands(t) {
    t.suite('HTTP API COMMAND TESTS');
    const db = await t.createDb('command_test');

    await t.http({
        description: 'POST /api/execute - Execute list command', method: 'POST', path: '/api/execute',
        body: { command: 'list', arguments: [] }, expect: '"success":true', category: SMOKE, critical: true
    });

    if (db) {
        await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
        await t.check('POST /api/execute - Execute schema command', SMOKE, false, async () => {
            const response = await t.client.request('POST', '/api/execute',
                JSON.stringify({ command: 'schema', arguments: [db, 'users'] }));
            const json = parseJson(response.body);
            return json && json.success === true && typeof json.result === 'string' && json.result.includes('fields')
                ? pass('Schema returned through /api/execute', { method: 'POST', endpoint: '/api/execute', httpStatus: response.statusCode })
                : fail(`Unexpected response: ${short(response.body, 200)}`);
        });
    }

    await t.http({
        description: 'POST /api/execute - Unknown command is accepted', method: 'POST', path: '/api/execute',
        body: { command: 'noop', arguments: [] }, expect: '"success":true', category: SMOKE, critical: false
    });
    await t.http({
        description: 'POST /api/execute - Missing command field', method: 'POST', path: '/api/execute',
        body: { arguments: [] }, expect: '"success":false', successOnly: true, strict: true, category: SMOKE, critical: false
    });
    await t.http({
        description: 'POST /api/execute - Empty body', method: 'POST', path: '/api/execute',
        body: null, expect: '"success":false', successOnly: true, strict: true, category: SMOKE, critical: false
    });
    await t.http({
        description: 'POST /api/execute - Invalid JSON', method: 'POST', path: '/api/execute',
        body: 'not json', expect: '"success":false', successOnly: true, strict: true, category: SMOKE, critical: false
    });
}

async function suiteHttpErrors(t) {
    t.suite('HTTP API ERROR HANDLING TESTS');

    await t.http({
        description: 'POST /api/databases - Invalid database name', method: 'POST', path: '/api/databases',
        body: { name: 'invalid/name' }, expect: '"success":false', successOnly: true, strict: true,
        category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/databases/nonexistent/collections - Non-existent database', method: 'GET',
        path: '/api/databases/nonexistent/collections', expect: '"success":false', successOnly: true, strict: true,
        category: SMOKE, critical: true
    });
    await t.http({
        description: 'GET /api/databases/testdb/collections/nonexistent/instances - Non-existent collection', method: 'GET',
        path: '/api/databases/testdb/collections/nonexistent/instances', expect: '"success":false',
        successOnly: true, category: SMOKE, critical: true
    });
    await t.http({
        description: 'POST /api/databases - Invalid JSON', method: 'POST', path: '/api/databases',
        body: 'invalid json', expect: '"success":false', successOnly: true, strict: true,
        category: SMOKE, critical: true
    });
    await t.check('PATCH /api/databases/testdb - Method not allowed', SMOKE, true, async () => {
        const response = await t.client.request('PATCH', '/api/databases/testdb');
        const extra = { method: 'PATCH', endpoint: '/api/databases/testdb', httpStatus: response.statusCode };
        return response.statusCode === 405
            ? pass(`HTTP 405, Allow: ${response.headers.allow || 'n/a'}`, extra)
            : fail(`Expected 405 Method Not Allowed, got ${response.statusCode}`, extra);
    });
    await t.check('GET /api/unknown - Unknown endpoint returns 404', SMOKE, false, async () => {
        const response = await t.client.request('GET', '/api/unknown');
        const extra = { method: 'GET', endpoint: '/api/unknown', httpStatus: response.statusCode };
        return response.statusCode === 404 && response.body.includes('"success":false')
            ? pass('HTTP 404 with success:false', extra)
            : fail(`Expected 404, got ${response.statusCode}`, extra);
    });
    await t.http({
        description: 'POST /api/databases/{db}/collections - Missing body', method: 'POST',
        path: '/api/databases/nonexistent/collections', body: null, expect: '"success":false',
        successOnly: true, strict: true, category: SMOKE, critical: false
    });
}

async function suiteSecurity(t) {
    t.suite('SECURITY & INJECTION TESTS');
    const db = await t.createDb('security_test');
    if (db) {
        await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
        await t.insert(db, 'users', { name: 'Alice', age: 30 });
    }
    const baseDir = t.opts.baseDir;

    // ---- HTTP security tests (newtest.c run_security_tests_http) ----
    await t.http({
        description: 'HTTP: SQL injection attempt in query', method: 'GET',
        path: `/api/databases/${db || 'testdb'}/collections/users/instances?query=${encodeURIComponent("name:' OR 1=1--")}`,
        expect: '"success":', successOnly: true, category: SECURITY, critical: true
    });
    await t.http({
        description: 'HTTP: JSON injection attempt', method: 'POST', path: '/api/databases',
        body: '{"name":"\\"}, \\"malicious\\": true, \\"age\\":30}', expect: '"success":false',
        successOnly: true, strict: true, category: SECURITY, critical: true
    });
    await t.http({
        description: 'HTTP: Path traversal attempt', method: 'GET', path: '/api/databases/../etc/passwd',
        expect: '"success":false', successOnly: true, strict: true, category: SECURITY, critical: true
    });
    await t.http({
        description: 'HTTP: Very long URL (buffer overflow test)', method: 'GET',
        path: `/api/databases/${'a'.repeat(1000)}`, expect: '"success":false', successOnly: true,
        strict: true, category: SECURITY, critical: true
    });
    await t.http({
        description: 'HTTP: Malformed JSON', method: 'POST', path: '/api/databases',
        body: '{name: test}', expect: '"success":false', successOnly: true, strict: true,
        category: SECURITY, critical: true
    });

    // ---- CLI security tests executed through the API ----
    await t.check('Directory traversal prevention - database name', SECURITY, true, async () => {
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: '../evil' }));
        const json = parseJson(response.body);
        if (!json || json.success !== false) return fail(`Not rejected: ${short(response.body, 150)}`);
        const databases = await t.listDatabases();
        if (databases && (databases.includes('evil') || databases.includes('../evil'))) return fail('evil database listed');
        if (t.fileChecks && t.createdSinceStart(path.resolve(baseDir, '..', 'evil'))) return fail('evil directory created outside base dir');
        return pass(`Rejected: ${json.error}`);
    });

    await t.check('Directory traversal prevention - collection name', SECURITY, true, async () => {
        if (!db) return fail('security database unavailable');
        const response = await t.client.request('POST', `/api/databases/${db}/collections`,
            JSON.stringify({ name: '../../evil', schema: [F('name', 'string')] }));
        const json = parseJson(response.body);
        if (!json || json.success !== false) return fail(`Not rejected: ${short(response.body, 150)}`);
        if (t.fileChecks && t.createdSinceStart(path.resolve(baseDir, db, '..', '..', 'evil'))) {
            return fail('evil directory created outside base dir');
        }
        return pass(`Rejected: ${json.error}`);
    });

    await t.check("Special characters in database names - rejection ('invalid/name')", SECURITY, true, async () => {
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: 'invalid/name' }));
        const json = parseJson(response.body);
        if (!json || json.success !== false) return fail(`Not rejected: ${short(response.body, 150)}`);
        if (t.fileChecks && fs.existsSync(path.join(baseDir, 'invalid', 'name'))) return fail('invalid/name directory created');
        return pass(`Rejected: ${json.error}`);
    });

    const injectionNames = [
        ['Command injection attempt - semicolon', 'test; rm -rf /'],
        ['Command injection attempt - backticks', 'test`id`'],
        ['Command injection attempt - command substitution', 'test$(id)'],
        ['Command injection attempt - pipe and ampersand', 'test|cat&whoami']
    ];
    for (const [description, name] of injectionNames) {
        await t.check(description, SECURITY, true, async () => {
            const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name }));
            const json = parseJson(response.body);
            if (!json || json.success !== false) return fail(`Not rejected: ${short(response.body, 150)}`);
            const databases = await t.listDatabases();
            if (databases && databases.some((d) => d.includes('rm') || d.includes('whoami'))) return fail('database created');
            return pass(`Injection prevented: ${json.error}`);
        });
    }

    await t.check('SQL-like injection in query does not leak data', SECURITY, true, async () => {
        if (!db) return fail('security database unavailable');
        const listed = await t.list(db, 'users', "name:' OR 1=1--");
        return listed.ok && listed.instances.length === 0
            ? pass('Injection handled: no instances matched')
            : fail(`Injection returned ${listed.instances.length} instances`);
    });

    await t.check('Very long name - buffer overflow protection (300 chars)', SECURITY, true, async () => {
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: 'a'.repeat(300) }));
        const json = parseJson(response.body);
        return json && json.success === false ? pass(`Rejected: ${json.error}`) : fail(`Not rejected: ${short(response.body, 150)}`);
    });
}

async function expectRejection(t, db, document, description, label) {
    return t.check(description, SCHEMA, false, async () => {
        const result = await t.insert(db, 'users', document);
        const extra = { method: 'POST', endpoint: `/api/databases/${db}/collections/users/instances`, httpStatus: result.resp.statusCode };
        if (!result.json) return fail(`Malformed response: ${short(result.resp.body, 150)}`, extra);
        if (!result.ok) return pass(`Correctly rejected: ${short(result.resp.body, 120)}`, extra);
        return warn(`${label} was accepted - the server does not enforce schema on insert (document model)`, extra);
    });
}

async function suiteSchemaEnforcement(t) {
    t.suite('SCHEMA ENFORCEMENT TESTS');
    const db = await t.createDb('enforce_test');
    if (!db) { t.setupFailure('schema enforcement tests', SCHEMA); return; }
    const created = await t.createCollection(db, 'users', [
        F('name', 'string', true), F('age', 'int', true), F('email', 'string', true), F('active', 'bool')
    ]);
    if (!created) { t.setupFailure('schema enforcement collection', SCHEMA); return; }

    await t.check('Valid insert - all required fields', SCHEMA, true, async () => {
        const result = await t.insert(db, 'users', { name: 'Valid User', email: 'valid@test.com', age: 30, active: true });
        const listed = await t.list(db, 'users');
        return result.ok && listed.instances.length >= 1 ? pass('Inserted and listed') : fail(`Insert failed: ${short(result.resp.body, 150)}`);
    });
    await t.check('Valid insert - HTTP variant (without optional field)', SCHEMA, true, async () => {
        const result = await t.insert(db, 'users', { name: 'Valid User 2', age: 31, email: 'valid2@test.com' });
        return result.ok ? pass('Inserted') : fail(`Insert failed: ${short(result.resp.body, 150)}`);
    });

    await expectRejection(t, db, { age: 30, email: 'missing@test.com' },
        "Missing required field 'name' (should be rejected)", 'Insert without required field');
    await expectRejection(t, db, { name: 'Type Test', email: 'type@test.com', age: 'thirty', active: true },
        'Wrong type - string for age (should be rejected)', 'String for integer field');

    await t.check('Extra field not in schema (document flexibility)', SCHEMA, false, async () => {
        const result = await t.insert(db, 'users', {
            name: 'Extra Field', email: 'extra@test.com', age: 25, active: true, extra: 'should this be allowed?'
        });
        return result.ok
            ? pass('Extra fields allowed (document model)')
            : warn('Extra fields rejected (strict schema)');
    });

    await expectRejection(t, db, { name: 'Bool Test', email: 'bool@test.com', age: 25, active: 'yes' },
        "Invalid boolean value 'yes' - should be true/false", 'Invalid boolean');
}

async function unsupportedQueryCheck(t, db, collection, query, description) {
    return t.check(description, QUERY, false, async () => {
        const response = await t.client.request('GET', t.instancesPath(db, collection, query));
        const json = parseJson(response.body);
        const extra = { method: 'GET', endpoint: short(t.instancesPath(db, collection, query), 200), httpStatus: response.statusCode };
        if (!json) return fail(`Malformed response: ${short(response.body, 150)}`, extra);
        if (json.success === false) return pass(`Unsupported query rejected: ${json.error}`, extra);
        const count = Array.isArray(json.instances) ? json.instances.length : -1;
        if (count === 0) return pass('Unsupported syntax handled gracefully: no matches, no crash (equality-only query language)', extra);
        return warn(`Query "${query}" matched ${count} instances (operator may be implemented)`, extra);
    });
}

async function suiteQuery(t) {
    t.suite('QUERY LANGUAGE & INDEXING TESTS');
    const db = await t.createDb('query_test');
    if (!db) { t.setupFailure('query tests', QUERY); return; }
    const okUsers = await t.createCollection(db, 'users', [
        F('name', 'string', true, true), F('age', 'int', false, true), F('email', 'string'), F('salary', 'float')
    ]);
    const okHttp = await t.createCollection(db, 'http_users', [
        F('name', 'string', true), F('age', 'int'), F('salary', 'float')
    ]);
    if (!okUsers || !okHttp) { t.setupFailure('query collections', QUERY); return; }

    for (let i = 0; i < 50; i++) {
        await t.insert(db, 'users', { name: `User${i}`, age: 20 + (i % 30), email: `user${i}@test.com`, salary: 30000 + i * 1000 });
    }
    for (let i = 0; i < 20; i++) {
        await t.insert(db, 'http_users', { name: `HTTPUser${i}`, age: 20 + (i % 20), salary: 30000 + i * 1000 });
    }

    await t.check('QUERY 1: Equality query - age:25', QUERY, true, async () => {
        const listed = await t.list(db, 'users', 'age:25');
        return listed.ok && listed.instances.length === 2 && listed.instances.every((i) => i.age === 25)
            ? pass('Found 2 records (User5, User35)')
            : fail(`Expected 2 records with age 25, got ${listed.instances.length}`);
    });
    await unsupportedQueryCheck(t, db, 'users', 'age>30', 'QUERY 2: Greater than query - age>30 (feature test)');
    await unsupportedQueryCheck(t, db, 'users', 'age<25', 'QUERY 3: Less than query - age<25 (feature test)');
    await t.check('QUERY 4: AND query - age:25,name:User5', QUERY, true, async () => {
        const listed = await t.list(db, 'users', 'age:25,name:User5');
        return listed.ok && listed.instances.length === 1 && listed.instances[0].name === 'User5'
            ? pass('AND query matched User5 only')
            : fail(`Expected User5 only, got ${listed.instances.length} records`);
    });
    await t.check('QUERY 4b: AND query with contradicting conditions - age:25,name:User1', QUERY, false, async () => {
        const listed = await t.list(db, 'users', 'age:25,name:User1');
        return listed.ok && listed.instances.length === 0 ? pass('No match (User1 has age 21)') : fail(`Got ${listed.instances.length} records`);
    });
    await unsupportedQueryCheck(t, db, 'users', 'age:25 OR age:30', 'QUERY 5: OR query - age:25 OR age:30 (feature test)');
    await unsupportedQueryCheck(t, db, 'users', 'age:25-35', 'QUERY 6: Range query - age:25-35 (feature test)');
    await t.check('QUERY 7: String equality query - name:User7', QUERY, false, async () => {
        const listed = await t.list(db, 'users', 'name:User7');
        return listed.ok && listed.instances.length === 1 && listed.instances[0].email === 'user7@test.com'
            ? pass('User7 found') : fail(`Got ${listed.instances.length} records`);
    });
    await t.check('QUERY 8: Query by _id returns exactly one record', QUERY, false, async () => {
        const all = await t.list(db, 'users', 'age:25');
        if (all.instances.length === 0) return fail('No records to take an id from');
        const id = all.instances[0]._id;
        const listed = await t.list(db, 'users', `_id:${id}`);
        return listed.ok && listed.instances.length === 1 && listed.instances[0]._id === id
            ? pass(`_id ${id} found`) : fail(`Got ${listed.instances.length} records`);
    });

    // HTTP query tests (newtest.c run_query_language_tests_http)
    await t.http({
        description: 'HTTP: Equality query - age:25', method: 'GET',
        path: `/api/databases/${db}/collections/http_users/instances?query=${encodeURIComponent('age:25')}`,
        expect: '"instances":', category: QUERY, critical: false
    });
    await t.http({
        description: 'HTTP: Query with no matches', method: 'GET',
        path: `/api/databases/${db}/collections/http_users/instances?query=${encodeURIComponent('age:999')}`,
        expect: '"instances":[]', category: QUERY, critical: false
    });
}

async function suiteIntegrity(t) {
    t.suite('DATA INTEGRITY TESTS');
    const db = await t.createDb('integrity_test');
    if (!db) { t.setupFailure('integrity tests', INTEGRITY); return; }
    const created = await t.createCollection(db, 'data', [F('value', 'string')]);
    if (!created) { t.setupFailure('integrity collection', INTEGRITY); return; }
    for (let i = 0; i < 10; i++) await t.insert(db, 'data', { value: `test_data_${i}` });

    const needsFiles = 'File-level verification needs a local data directory (managed server or --base-dir)';

    await t.check('INTEGRITY 1: Data file header verification (magic 0x53594442, version 2)', INTEGRITY, true, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const header = t.readHeader(db, 'data');
        if (!header) return fail('Could not read data file header');
        if (header.magic !== FILE_MAGIC_NUMBER) return fail(`Invalid magic ${header.magic.toString(16)} (bytes ${header.magicBytes})`);
        if (header.version !== FILE_VERSION_NUMBER) return fail(`Unexpected version ${header.version}`);
        return pass(`Valid header (little-endian bytes ${header.magicBytes} = "BDYS" = 0x53594442), version ${header.version}`);
    });

    await t.check('INTEGRITY 2: Record count verification (header vs API)', INTEGRITY, true, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const header = t.readHeader(db, 'data');
        const listed = await t.list(db, 'data');
        if (!header) return fail('Could not read header');
        return header.recordCount === listed.instances.length && listed.instances.length > 0
            ? pass(`Header count (${header.recordCount}) matches actual (${listed.instances.length})`)
            : fail(`Header count (${header.recordCount}) != actual (${listed.instances.length})`);
    });

    await t.check('INTEGRITY 3: Header file size matches the real file size', INTEGRITY, false, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const header = t.readHeader(db, 'data');
        if (!header) return fail('Could not read header');
        return header.fileSize === header.actualSize && header.freeOffset === header.fileSize
            ? pass(`fileSize=${header.fileSize}, freeOffset=${header.freeOffset}`)
            : fail(`header fileSize=${header.fileSize}, freeOffset=${header.freeOffset}, actual=${header.actualSize}`);
    });

    await t.check('INTEGRITY 4: Data file grows with inserts', INTEGRITY, false, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const before = fs.statSync(t.dataFilePath(db, 'data')).size;
        const result = await t.insert(db, 'data', { value: 'test_data_grow' });
        const after = fs.statSync(t.dataFilePath(db, 'data')).size;
        return result.ok && after > before ? pass(`${before} -> ${after} bytes`) : fail(`size ${before} -> ${after}`);
    });

    await t.check('INTEGRITY 5: Every record has a valid UUID, timestamp and unique id', INTEGRITY, true, async () => {
        const listed = await t.list(db, 'data');
        const ids = new Set(listed.instances.map((i) => i._id));
        const valid = listed.instances.every((i) => UUID_REGEX.test(String(i._id)) && typeof i._created_at === 'number');
        return listed.ok && valid && ids.size === listed.instances.length
            ? pass(`${ids.size} unique valid records`) : fail('Invalid or duplicate ids detected');
    });
}

async function suiteEdgeCases(t) {
    t.suite('EDGE CASE TESTS');
    const db = await t.createDb('edge_test');
    if (!db) { t.setupFailure('edge case tests', EDGE); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('edge case collection', EDGE); return; }
    await t.insert(db, 'users', { name: 'Edge One', age: 1 });
    await t.insert(db, 'users', { name: 'Edge Two', age: 2 });

    const collectionsUrl = `/api/databases/${db}/collections`;

    await t.http({
        description: 'Empty database name', method: 'POST', path: '/api/databases', body: { name: '' },
        expect: '"success":false', successOnly: true, strict: true, category: EDGE, critical: true
    });
    await t.http({
        description: 'Empty collection name', method: 'POST', path: collectionsUrl,
        body: { name: '', schema: [F('name', 'string')] }, expect: '"success":false',
        successOnly: true, strict: true, category: EDGE, critical: true
    });
    await t.http({
        description: 'Maximum length field name (64 chars) is handled', method: 'POST', path: collectionsUrl,
        body: { name: 'maxfield', schema: [F('a'.repeat(64), 'string')] }, expect: '"success":',
        successOnly: true, category: EDGE, critical: false
    });
    await t.check('Empty query string returns all instances', EDGE, false, async () => {
        const response = await t.client.request('GET', `/api/databases/${db}/collections/users/instances?query=`);
        const json = parseJson(response.body);
        return json && json.success === true && Array.isArray(json.instances) && json.instances.length === 2
            ? pass('2 instances returned', { httpStatus: response.statusCode })
            : fail(`Unexpected: ${short(response.body, 200)}`);
    });
    await t.check('Very long query value (1200 chars) is handled', EDGE, false, async () => {
        const listed = await t.list(db, 'users', `name:${'a'.repeat(1200)}`);
        return listed.ok && listed.instances.length === 0 ? pass('Handled: no matches') : fail(`Unexpected: ${short(listed.resp.body, 200)}`);
    });
    await t.check('Create collection with zero fields is rejected', EDGE, true, async () => {
        const response = await t.client.request('POST', collectionsUrl, JSON.stringify({ name: 'empty', schema: [] }));
        const json = parseJson(response.body);
        if (!json || json.success !== false) return fail(`Not rejected: ${short(response.body, 150)}`);
        const collections = await t.listCollections(db);
        return collections && !collections.includes('empty') ? pass(`Rejected: ${json.error}`) : fail('empty collection was created');
    });
    await t.check('Handle duplicate database creation', EDGE, false, async () => {
        const before = await t.listDatabases();
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: db }));
        const json = parseJson(response.body);
        const after = await t.listDatabases();
        return json && json.success === false && before && after && before.filter((d) => d === db).length === 1 &&
            after.filter((d) => d === db).length === 1
            ? pass(`Rejected: ${json.error}`) : fail(`Unexpected: ${short(response.body, 150)}`);
    });
    await t.check('Handle duplicate collection creation', EDGE, false, async () => {
        const response = await t.client.request('POST', collectionsUrl,
            JSON.stringify({ name: 'users', schema: [F('name', 'string')] }));
        const json = parseJson(response.body);
        const collections = await t.listCollections(db);
        return json && json.success === false && collections && collections.filter((c) => c === 'users').length === 1
            ? pass(`Rejected: ${json.error}`) : fail(`Unexpected: ${short(response.body, 150)}`);
    });
    await t.http({
        description: 'Handle missing database queries', method: 'GET',
        path: `/api/databases/nonexistentdb/collections/users/instances?query=${encodeURIComponent('name:test')}`,
        expect: '"success":', successOnly: true, category: EDGE, critical: false
    });
    await t.http({
        description: 'Handle missing collection queries', method: 'GET',
        path: `/api/databases/${db}/collections/nonexistent/instances?query=${encodeURIComponent('name:test')}`,
        expect: '"success":', successOnly: true, category: EDGE, critical: false
    });
    await t.check('Handle malformed queries (no field:value format)', EDGE, false, async () => {
        const listed = await t.list(db, 'users', 'invalid-query-format');
        return listed.ok && listed.instances.length === 0 ? pass('Malformed query returns no matches') : fail(`Unexpected: ${short(listed.resp.body, 150)}`);
    });
    await t.check('Handle schema validation failures (unknown field insert)', EDGE, false, async () => {
        const result = await t.insert(db, 'users', { invalid_field: 'value' });
        return result.json && 'success' in result.json
            ? pass(result.ok ? 'Accepted (document model)' : `Rejected: ${short(result.resp.body, 100)}`)
            : fail(`Malformed response: ${short(result.resp.body, 150)}`);
    });
}

async function suitePerformanceStandard(t) {
    t.suite('PERFORMANCE & SCALABILITY TESTS');
    const db = await t.createDb('perf_test');
    if (!db) { t.setupFailure('performance tests', PERFORMANCE); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string'), F('age', 'int')]);
    if (!created) { t.setupFailure('performance collection', PERFORMANCE); return; }

    await t.check('PERF 1: Single insert latency', PERFORMANCE, false, async () => {
        const started = Date.now();
        const result = await t.insert(db, 'users', { name: 'Perf User', age: 30 });
        const elapsed = Date.now() - started;
        if (!result.ok) return fail('Insert failed');
        return elapsed < 100 ? pass(`Insert latency: ${elapsed} ms`) : warn(`Insert latency high: ${elapsed} ms`);
    });

    await t.check('PERF 2: Batch insert - 100 records', PERFORMANCE, false, async () => {
        const started = Date.now();
        let success = 0;
        for (let i = 0; i < 100; i++) {
            const result = await t.insert(db, 'users', { name: `BatchUser${i}`, age: 20 + (i % 50) });
            if (result.ok) success++;
        }
        const elapsed = Date.now() - started;
        const average = success > 0 ? (elapsed / success).toFixed(2) : 'n/a';
        const listed = await t.list(db, 'users');
        if (listed.instances.length !== success + 1) {
            return fail(`Record count mismatch: ${listed.instances.length} stored vs ${success + 1} expected`);
        }
        return success >= 95
            ? pass(`${success}/100 inserts, ${elapsed} ms total, avg ${average} ms`)
            : warn(`Only ${success}/100 inserts succeeded`);
    });

    await t.check('PERF 3: Query performance - exact match', PERFORMANCE, false, async () => {
        const started = Date.now();
        const listed = await t.list(db, 'users', 'age:30');
        const elapsed = Date.now() - started;
        if (!listed.ok) return fail('Query failed');
        return elapsed < 200 ? pass(`Query time: ${elapsed} ms (${listed.instances.length} matches)`) : warn(`Query time high: ${elapsed} ms`);
    });

    await t.check('PERF 4: Legacy thresholds - batch of 50 records', PERFORMANCE, false, async () => {
        await t.createCollection(db, 'legacy', [F('name', 'string', true), F('age', 'int'), F('email', 'string')]);
        const singleStart = Date.now();
        await t.insert(db, 'legacy', { name: 'SingleUser', age: 30, email: 'single@test.com' });
        const singleTime = Date.now() - singleStart;

        const batchStart = Date.now();
        let success = 0;
        for (let i = 0; i < 50; i++) {
            const result = await t.insert(db, 'legacy', { name: `User${i}`, age: 20 + (i % 40), email: `user${i}@test.com` });
            if (result.ok) success++;
        }
        const batchTime = Date.now() - batchStart;
        const average = batchTime / 50;

        const queryStart = Date.now();
        await t.list(db, 'legacy', 'age:25');
        const queryTime = Date.now() - queryStart;

        const count = (await t.list(db, 'legacy')).instances.length;
        const summary = `single ${singleTime} ms, batch ${batchTime} ms (avg ${average.toFixed(2)} ms), ` +
            `query ${queryTime} ms, ${success}/50 inserted, ${count} records stored`;
        if (count !== success + 1) return fail(`Record count mismatch: ${summary}`);
        return singleTime < 1000 && average < 500 && queryTime < 500
            ? pass(`Performance within acceptable limits: ${summary}`)
            : warn(`Performance may need optimization: ${summary}`);
    });

    await t.check('HTTP PERF: Insert latency (10 inserts)', PERFORMANCE, false, async () => {
        const started = Date.now();
        let success = 0;
        for (let i = 0; i < 10; i++) {
            const result = await t.insert(db, 'users', { name: `PerfUser${i}`, age: 20 + i });
            if (result.ok) success++;
        }
        const elapsed = Date.now() - started;
        const average = (elapsed / Math.max(success, 1)).toFixed(2);
        return success >= 9 ? pass(`HTTP insert latency: ${average} ms/op`) : warn(`Only ${success}/10 inserts succeeded`);
    });
}

async function suiteConcurrencyStandard(t) {
    t.suite('CONCURRENCY & THREAD SAFETY TESTS');
    const db = await t.createDb('concurrency_test');
    if (!db) { t.setupFailure('concurrency tests', CONCURRENCY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('concurrency collection', CONCURRENCY); return; }

    await t.check('CONCURRENCY 1: Two workers - 100 inserts each', CONCURRENCY, true, async () => {
        const work = await insertWorkload(t, db, 'users', 2, 100, 'Thread');
        const listed = await t.list(db, 'users');
        return listed.instances.length === work.totalSuccess && work.totalSuccess === 200
            ? pass(`All ${work.totalSuccess} records inserted successfully in ${work.durationMs} ms`)
            : fail(`Expected 200 records, got ${listed.instances.length} (successful inserts: ${work.totalSuccess})`);
    });

    await t.check("CONCURRENCY 2: Readers don't block writers", CONCURRENCY, false, async () => {
        const before = (await t.list(db, 'users')).instances.length;
        let stopReader = false;
        let reads = 0;
        const reader = (async () => {
            while (!stopReader) {
                await t.list(db, 'users');
                reads++;
                await sleep(10);
            }
        })();
        await sleep(50);
        let writeSuccess = 0;
        for (let i = 0; i < 20; i++) {
            const result = await t.insert(db, 'users', { name: `RW${i}` });
            if (result.ok) writeSuccess++;
            await sleep(5);
        }
        stopReader = true;
        await reader;
        const after = (await t.list(db, 'users')).instances.length;
        if (writeSuccess >= 18 && after === before + writeSuccess) {
            return pass(`Writers completed while readers active: ${writeSuccess}/20 (${reads} concurrent reads)`);
        }
        if (writeSuccess >= 18) return fail(`Count mismatch: ${after} stored vs ${before + writeSuccess} expected`);
        return warn(`Writers blocked by readers: only ${writeSuccess}/20 succeeded`);
    });
}

async function runLevel1(t) {
    await suiteSmokeHttp(t);
    await suiteSmokeApi(t);
    await suiteHttpDatabases(t);
    await suiteHttpCollections(t);
    await suiteHttpInstances(t);
    await suiteHttpCommands(t);
    await suiteHttpErrors(t);
    await suiteSecurity(t);
    await suiteSchemaEnforcement(t);
    await suiteQuery(t);
    await suiteIntegrity(t);
    await suiteEdgeCases(t);
    await suitePerformanceStandard(t);
    await suiteConcurrencyStandard(t);
}

// ==================== LEVEL 2 SUITES (COMPREHENSIVE) ====================

async function suiteConcurrencyHigh(t) {
    t.suite('CONCURRENCY & THREAD SAFETY TESTS - HIGH CONCURRENCY');
    const db = await t.createDb('concurrency_test');
    if (!db) { t.setupFailure('high concurrency tests', CONCURRENCY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('high concurrency collection', CONCURRENCY); return; }

    await t.check('CONCURRENCY 3: 10 workers - 50 inserts each (high concurrency)', CONCURRENCY, true, async () => {
        const work = await insertWorkload(t, db, 'users', 10, 50, 'Thread');
        const listed = await t.list(db, 'users');
        return listed.instances.length === work.totalSuccess && work.totalSuccess >= 10 * 50 * 0.9
            ? pass(`${listed.instances.length}/500 records inserted successfully in ${work.durationMs} ms`)
            : fail(`Expected ~500, got ${listed.instances.length} (successful: ${work.totalSuccess})`);
    });

    const httpDb = await t.createDb('http_conc');
    if (!httpDb) { t.setupFailure('HTTP concurrency tests', CONCURRENCY); return; }
    await t.createCollection(httpDb, 'users', [F('name', 'string', true), F('age', 'int')]);

    await t.check('HTTP CONCURRENCY: 5 concurrent workers - 25 inserts each', CONCURRENCY, true, async () => {
        const work = await insertWorkload(t, httpDb, 'users', 5, 25, 'HTTP_Thread');
        const listed = await t.list(httpDb, 'users');
        return listed.instances.length === work.totalSuccess && work.totalSuccess >= 5 * 25 * 0.9
            ? pass(`HTTP concurrency: ${listed.instances.length}/${work.totalSuccess} records`)
            : fail(`Expected ${5 * 25}, got ${listed.instances.length} records (successful: ${work.totalSuccess})`);
    });
}

async function suiteDurability(t) {
    t.suite('DURABILITY & CRASH RECOVERY TESTS');
    const db = await t.createDb('durability_test');
    if (!db) { t.setupFailure('durability tests', DURABILITY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int'), F('data', 'string')]);
    if (!created) { t.setupFailure('durability collection', DURABILITY); return; }
    const needsManaged = 'Requires a test-managed server (start without --url so the test can kill and restart it)';
    const needsFiles = 'File-level verification needs a local data directory';

    await t.check('DURABILITY 1: Insert with immediate durability', DURABILITY, true, async () => {
        const result = await t.insert(db, 'users', { name: 'Durable User', age: 25, data: 'Test data' });
        const listed = await t.list(db, 'users');
        return result.ok && listed.instances.length >= 1
            ? pass('Record present immediately after insert')
            : fail('Record not found after insert');
    });

    await t.check('DURABILITY 2: Crash recovery - server killed (SIGKILL) right after insert acknowledged', DURABILITY, false, async () => {
        if (!t.server.managed) return skip(needsManaged);
        const before = (await t.list(db, 'users')).instances.length;
        const result = await t.insert(db, 'users', { name: 'Crash Test', age: 99, data: 'Should recover' });
        if (!result.ok) return fail('Insert failed before crash');
        await t.server.kill();
        const restarted = await t.server.start();
        if (!restarted) return fail('Server failed to restart after crash');
        const after = await t.list(db, 'users');
        const found = after.instances.some((i) => i.name === 'Crash Test');
        return found && after.instances.length >= before + 1
            ? pass('Data survived crash')
            : warn('Data lost on crash (acknowledged write not durable)');
    });

    await t.check('DURABILITY 3: File system consistency after abnormal termination (kill during bulk insert)', DURABILITY, true, async () => {
        if (!t.server.managed) return skip(needsManaged);
        const before = (await t.list(db, 'users')).instances.length;
        let stop = false;
        let acked = 0;
        const background = (async () => {
            for (let i = 0; i < 10 && !stop; i++) {
                const result = await t.insert(db, 'users', { name: `Bulk${i}` });
                if (result.ok) acked++;
            }
        })();
        await sleep(50);
        await t.server.kill();
        stop = true;
        await background;
        const restarted = await t.server.start();
        if (!restarted) return fail('Server failed to restart after abnormal termination');
        const listed = await t.list(db, 'users');
        if (!listed.ok) return fail(`Collection unreadable after crash: ${short(listed.resp.body, 150)}`);
        let headerNote = '';
        if (t.fileChecks) {
            const header = t.readHeader(db, 'users');
            if (!header || header.magic !== FILE_MAGIC_NUMBER) return fail('Data file header corrupted after crash');
            headerNote = `, header valid (${header.recordCount} records)`;
        }
        if (listed.instances.length < before + acked) {
            return fail(`Acknowledged writes lost: ${listed.instances.length} stored < ${before + acked} expected`);
        }
        return pass(`File readable, ${listed.instances.length} records (${acked} acknowledged before kill)${headerNote}`);
    });

    await t.check('DURABILITY 3b: Database accepts writes after abnormal termination', DURABILITY, true, async () => {
        const result = await t.insert(db, 'users', { name: 'After Crash', age: 1 });
        const listed = await t.list(db, 'users', 'name:After Crash');
        return result.ok && listed.instances.length === 1 ? pass('Writes continue to work') : fail('Write after crash failed');
    });

    await t.check('DURABILITY 4: Bulk insert durability (100 records)', DURABILITY, true, async () => {
        const started = Date.now();
        let success = 0;
        for (let i = 0; i < 100; i++) {
            const result = await t.insert(db, 'users', { name: `BulkUser${i}`, age: 20 + (i % 50) });
            if (result.ok) success++;
        }
        const listed = await t.list(db, 'users');
        return listed.instances.length >= success && success > 90
            ? pass(`${listed.instances.length} stored, ${success}/100 acknowledged (${Date.now() - started} ms)`)
            : fail(`Only ${listed.instances.length}/${success} records persisted`);
    });

    // HTTP durability tests (newtest.c run_durability_tests_http)
    const httpDb = await t.createDb('http_durability');
    if (!httpDb) { t.setupFailure('HTTP durability tests', DURABILITY); return; }
    await t.createCollection(httpDb, 'users', [F('name', 'string', true), F('age', 'int')]);
    const instancesUrl = `/api/databases/${httpDb}/collections/users/instances`;

    await t.http({
        description: 'HTTP: Insert with durability verification', method: 'POST', path: instancesUrl,
        body: { name: 'Durable User', age: 30 }, expect: '"success":true', category: DURABILITY, critical: true
    });
    await t.check('HTTP: Bulk insert durability (50 records)', DURABILITY, true, async () => {
        const started = Date.now();
        let success = 0;
        for (let i = 0; i < 50; i++) {
            const result = await t.insert(httpDb, 'users', { name: `User${i}`, age: 20 + i });
            if (result.ok) success++;
        }
        const listed = await t.list(httpDb, 'users');
        return listed.instances.length >= success && success > 45
            ? pass(`${listed.instances.length}/${success} records (${Date.now() - started} ms)`)
            : fail(`Only ${listed.instances.length}/${success} records`);
    });

    await t.check('DURABILITY 5: Header record count matches API after crash recovery cycle', DURABILITY, false, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const header = t.readHeader(db, 'users');
        const listed = await t.list(db, 'users');
        if (!header) return fail('Could not read header');
        return header.recordCount === listed.instances.length
            ? pass(`Header ${header.recordCount} == API ${listed.instances.length}`)
            : fail(`Header ${header.recordCount} != API ${listed.instances.length}`);
    });
}

async function suitePerformanceLarge(t) {
    t.suite('PERFORMANCE & SCALABILITY TESTS - LARGE DATASET');
    const db = await t.createDb('large_test');
    if (!db) { t.setupFailure('large dataset tests', PERFORMANCE); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string'), F('age', 'int')]);
    if (!created) { t.setupFailure('large dataset collection', PERFORMANCE); return; }

    await t.check('PERF 5: Large dataset - 1000 records', PERFORMANCE, false, async () => {
        const started = Date.now();
        let success = 0;
        for (let i = 0; i < 1000; i++) {
            const result = await t.insert(db, 'users', { name: `LargeUser${i}`, age: 20 + (i % 50) });
            if (result.ok) success++;
        }
        const elapsed = Date.now() - started;
        const listed = await t.list(db, 'users');
        return listed.instances.length >= 1000
            ? pass(`All 1000 records inserted (${elapsed} ms, avg ${(elapsed / 1000).toFixed(2)} ms/op)`)
            : fail(`Only ${listed.instances.length}/1000 records inserted (${success} acknowledged)`);
    });

    await t.check('PERF 6: Query over 1000 records', PERFORMANCE, false, async () => {
        const started = Date.now();
        const listed = await t.list(db, 'users', 'age:30');
        const elapsed = Date.now() - started;
        if (!listed.ok) return fail('Query failed');
        return listed.instances.length === 20 && elapsed < 1000
            ? pass(`20 matches in ${elapsed} ms`)
            : (listed.instances.length === 20
                ? warn(`Query slow: ${elapsed} ms`)
                : fail(`Expected 20 matches, got ${listed.instances.length}`));
    });
}

async function suiteRecovery(t) {
    t.suite('RECOVERY & ERROR HANDLING TESTS');
    const db = await t.createDb('recovery_test');
    if (!db) { t.setupFailure('recovery tests', RECOVERY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('recovery collection', RECOVERY); return; }
    for (let i = 0; i < 5; i++) await t.insert(db, 'users', { name: `Initial${i}`, age: 20 + i });
    const needsManaged = 'Requires a test-managed server (start without --url)';

    await t.check('RECOVERY 1: Lock file cleanup after crash (stale lock does not block writes)', RECOVERY, false, async () => {
        if (!t.fileChecks) return skip('File-level verification needs a local data directory');
        const lockPath = path.join(t.opts.baseDir, db, 'users', '.data.lock');
        fs.writeFileSync(lockPath, 'stale lock\n');
        const before = (await t.list(db, 'users')).instances.length;
        const result = await t.insert(db, 'users', { name: 'Lock Test', age: 99 });
        const after = (await t.list(db, 'users')).instances.length;
        const lockExists = fs.existsSync(lockPath);
        if (!result.ok || after !== before + 1) return fail('Write blocked by stale lock file');
        return pass(`Stale lock handled: write succeeded; lock file ${lockExists ? 'left untouched (server has no file locking)' : 'removed'}`);
    });

    await t.check('RECOVERY 2: Data persists across graceful server restart', RECOVERY, true, async () => {
        if (!t.server.managed) return skip(needsManaged);
        const before = (await t.list(db, 'users')).instances.map((i) => i._id).sort();
        const restarted = await t.server.gracefulRestart();
        if (!restarted) return fail('Server failed to restart');
        const after = (await t.list(db, 'users')).instances.map((i) => i._id).sort();
        return JSON.stringify(before) === JSON.stringify(after) && before.length > 0
            ? pass(`${after.length} records identical after restart`)
            : fail(`Before ${before.length} records, after ${after.length} records`);
    });

    await t.check('RECOVERY 3: Data persists across hard crash (SIGKILL) and restart', RECOVERY, true, async () => {
        if (!t.server.managed) return skip(needsManaged);
        const before = (await t.list(db, 'users')).instances.map((i) => i._id).sort();
        const restarted = await t.server.crashAndRestart();
        if (!restarted) return fail('Server failed to restart');
        const after = (await t.list(db, 'users')).instances.map((i) => i._id).sort();
        return JSON.stringify(before) === JSON.stringify(after) && before.length > 0
            ? pass(`${after.length} records identical after crash`)
            : fail(`Before ${before.length} records, after ${after.length} records`);
    });

    await t.check('RECOVERY 4: Databases and collections are listed after restart', RECOVERY, true, async () => {
        const databases = await t.listDatabases();
        const collections = await t.listCollections(db);
        return databases && databases.includes(db) && collections && collections.includes('users')
            ? pass('Metadata intact') : fail('Database or collection missing after restart');
    });
}

async function runLevel2(t) {
    await suiteConcurrencyHigh(t);
    await suiteDurability(t);
    await suitePerformanceLarge(t);
    await suiteRecovery(t);
}

// ==================== LEVEL 3 SUITES (EXTREME) ====================

async function suiteStress(t) {
    t.suite('EXTREME STRESS TESTS');
    const db = await t.createDb('stress_test');
    if (!db) { t.setupFailure('stress tests', PERFORMANCE); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('stress collection', PERFORMANCE); return; }

    await t.check('STRESS TEST 1: 1000 concurrent inserts (10 workers x 100)', PERFORMANCE, true, async () => {
        const work = await insertWorkload(t, db, 'users', 10, 100, 'HTTP_Thread');
        const listed = await t.list(db, 'users');
        return listed.instances.length === work.totalSuccess && work.totalSuccess >= 10 * 100 * 0.95
            ? pass(`${listed.instances.length}/${work.totalSuccess} records in ${work.durationMs} ms`)
            : fail(`Expected ~1000, got ${listed.instances.length} (successful: ${work.totalSuccess})`);
    });

    await t.check('STRESS TEST 2: No duplicate ids after stress', INTEGRITY, true, async () => {
        const listed = await t.list(db, 'users');
        const ids = new Set(listed.instances.map((i) => i._id));
        return ids.size === listed.instances.length ? pass(`${ids.size} unique ids`) : fail(`${listed.instances.length - ids.size} duplicate ids`);
    });

    await t.check('STRESS TEST 3: Concurrent read storm (200 reads, 20 at a time)', PERFORMANCE, false, async () => {
        let ok = 0;
        const results = await runWorkers(20, 10, async () => {
            const listed = await t.list(db, 'users', 'age:30');
            if (listed.ok) ok++;
            return listed.ok;
        });
        const total = results.reduce((sum, item) => sum + item.success, 0);
        return total === 200 && ok === 200 ? pass('All 200 reads succeeded') : fail(`${total}/200 reads succeeded`);
    });
}

async function suiteCorruption(t) {
    t.suite('DATA CORRUPTION TESTS');
    const needsFiles = 'Requires a local data directory (managed server or --base-dir) to corrupt the data file';
    const db = await t.createDb('corrupt_test');
    if (!db) { t.setupFailure('corruption tests', INTEGRITY); return; }
    const okUsers = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    const okHealthy = await t.createCollection(db, 'healthy', [F('name', 'string', true)]);
    if (!okUsers || !okHealthy) { t.setupFailure('corruption collections', INTEGRITY); return; }
    for (let i = 0; i < 5; i++) await t.insert(db, 'users', { name: `User${i}`, age: 20 + i });
    for (let i = 0; i < 3; i++) await t.insert(db, 'healthy', { name: `Healthy${i}` });

    let corrupted = false;
    await t.check('CORRUPTION 1: Corrupt data file header (magic number 0xDEADBEEF)', INTEGRITY, true, async () => {
        if (!t.fileChecks) return skip(needsFiles);
        const filePath = t.dataFilePath(db, 'users');
        const fd = fs.openSync(filePath, 'r+');
        const magic = Buffer.alloc(4);
        magic.writeUInt32LE(0xDEADBEEF, 0);
        fs.writeSync(fd, magic, 0, 4, 0);
        fs.closeSync(fd);
        corrupted = true;

        const response = await t.client.request('GET', t.instancesPath(db, 'users'));
        const json = parseJson(response.body);
        const extra = { method: 'GET', endpoint: t.instancesPath(db, 'users'), httpStatus: response.statusCode };
        if (response.statusCode === 400 || response.statusCode === 500) return pass('Server rejected corrupt file with an error status', extra);
        if (!json) return fail(`Malformed response: ${short(response.body, 150)}`, extra);
        if (json.success === false) return pass(`Server reported corruption: ${json.error}`, extra);
        if (Array.isArray(json.instances) && json.instances.length === 0) {
            return warn('Server did not crash and returned no data, but did not signal the corruption (empty list)', extra);
        }
        return fail('Server served data from a file with a corrupted header', extra);
    });

    await t.check('CORRUPTION 2: Other collections remain readable while one file is corrupt', INTEGRITY, true, async () => {
        if (!corrupted) return skip(needsFiles);
        const listed = await t.list(db, 'healthy');
        return listed.ok && listed.instances.length === 3 ? pass('Healthy collection unaffected') : fail('Healthy collection affected by corruption');
    });

    await t.check('CORRUPTION 3: Server stays alive after reading corrupt file', INTEGRITY, true, async () => {
        const response = await t.client.request('GET', '/api/databases');
        const json = parseJson(response.body);
        return json && json.success === true ? pass('Server responsive') : fail('Server unresponsive after corruption');
    });

    await t.check('CORRUPTION 4: Data is fully recovered after restoring the magic number', INTEGRITY, false, async () => {
        if (!corrupted) return skip(needsFiles);
        const filePath = t.dataFilePath(db, 'users');
        const fd = fs.openSync(filePath, 'r+');
        const magic = Buffer.alloc(4);
        magic.writeUInt32LE(FILE_MAGIC_NUMBER, 0);
        fs.writeSync(fd, magic, 0, 4, 0);
        fs.closeSync(fd);
        const listed = await t.list(db, 'users');
        return listed.ok && listed.instances.length === 5 ? pass('All 5 records readable again') : fail(`Got ${listed.instances.length}/5 records`);
    });
}

async function suiteMixedWorkload(t) {
    t.suite('MIXED WORKLOAD TESTS');
    const db = await t.createDb('mixed_test');
    if (!db) { t.setupFailure('mixed workload tests', CONCURRENCY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('mixed workload collection', CONCURRENCY); return; }

    const ids = [];
    for (let i = 0; i < 50; i++) {
        const result = await t.insert(db, 'users', { name: `User${i}`, age: 20 + i });
        if (result.ok) ids.push(result.id);
    }
    const toDelete = ids.slice(0, 10);
    const toUpdate = ids.slice(10, 30);

    const state = { reads: 0, readOk: 0, inserts: 0, insertOk: 0, updates: 0, updateOk: 0, deletes: 0, deleteOk: 0 };

    await t.check('MIXED 1: Concurrent read/write/update/delete operations all succeed', CONCURRENCY, true, async () => {
        const tasks = [];
        for (let i = 0; i < 40; i++) {
            tasks.push((async () => {
                state.reads++;
                const listed = await t.list(db, 'users', i % 2 ? `age:${20 + (i % 50)}` : undefined);
                if (listed.ok) state.readOk++;
            })());
        }
        for (let i = 0; i < 30; i++) {
            tasks.push((async () => {
                state.inserts++;
                const result = await t.insert(db, 'users', { name: `MixedNew${i}`, age: 100 + i });
                if (result.ok) state.insertOk++;
            })());
        }
        for (const id of toUpdate) {
            tasks.push((async () => {
                state.updates++;
                const response = await t.client.request('PUT', `/api/databases/${db}/collections/users/instances/${id}`,
                    JSON.stringify({ age: 999, note: 'updated' }));
                const json = parseJson(response.body);
                if (json && json.success === true) state.updateOk++;
            })());
        }
        for (const id of toDelete) {
            tasks.push((async () => {
                state.deletes++;
                const response = await t.client.request('DELETE', `/api/databases/${db}/collections/users/instances/${id}`);
                const json = parseJson(response.body);
                if (json && json.success === true) state.deleteOk++;
            })());
        }
        await Promise.all(tasks);
        const everything = state.readOk === state.reads && state.insertOk === state.inserts &&
            state.updateOk === state.updates && state.deleteOk === state.deletes;
        return everything
            ? pass(`reads ${state.readOk}/${state.reads}, inserts ${state.insertOk}/${state.inserts}, ` +
                `updates ${state.updateOk}/${state.updates}, deletes ${state.deleteOk}/${state.deletes}`)
            : fail(JSON.stringify(state));
    });

    await t.check('MIXED 2: Final record count equals initial + inserts - deletes', CONCURRENCY, true, async () => {
        const listed = await t.list(db, 'users');
        const expected = ids.length + state.insertOk - toDelete.length;
        return listed.instances.length === expected
            ? pass(`${listed.instances.length} records`) : fail(`Expected ${expected}, got ${listed.instances.length}`);
    });

    await t.check('MIXED 3: Deleted ids gone, updates applied, ids unique', CONCURRENCY, true, async () => {
        const listed = await t.list(db, 'users');
        const present = new Set(listed.instances.map((i) => i._id));
        const duplicates = listed.instances.length - present.size;
        const deletedStillThere = toDelete.filter((id) => present.has(id)).length;
        const updated = listed.instances.filter((i) => toUpdate.includes(i._id) && i.age === 999 && i.note === 'updated').length;
        return duplicates === 0 && deletedStillThere === 0 && updated === toUpdate.length
            ? pass(`${updated}/${toUpdate.length} updates applied, no duplicates, deleted records removed`)
            : fail(`duplicates=${duplicates}, deletedStillThere=${deletedStillThere}, updated=${updated}/${toUpdate.length}`);
    });
}

async function suiteLongRunning(t) {
    t.suite('LONG-RUNNING TESTS');
    const seconds = t.opts.longDuration;
    const db = await t.createDb('long_test');
    if (!db) { t.setupFailure('long-running tests', PERFORMANCE); return; }
    await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);

    await t.check(`LONG 1: Connection stability under continuous requests (${seconds}s)`, PERFORMANCE, false, async () => {
        if (seconds <= 0) return skip('Disabled (--long-duration=0)');
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        const latencies = [];
        let total = 0;
        let ok = 0;
        let inserted = 0;
        const started = Date.now();
        try {
            let iteration = 0;
            while (Date.now() - started < seconds * 1000) {
                iteration++;
                total++;
                const response = await t.client.request('GET', '/api/databases', null, 'application/json', { agent });
                latencies.push(response.durationMs);
                if (response.statusCode === 200 && response.body.includes('"success":true')) ok++;

                if (iteration % 4 === 0) {
                    total++;
                    const body = JSON.stringify({ name: `Long${iteration}`, age: iteration % 90 });
                    const insert = await t.client.request('POST', t.instancesPath(db, 'users'), body, 'application/json', { agent });
                    if (insert.statusCode === 200 && insert.body.includes('"success":true')) {
                        ok++;
                        inserted++;
                    }
                }
                await sleep(250);
            }
        } finally {
            agent.destroy();
        }
        const quarter = Math.max(1, Math.floor(latencies.length / 4));
        const avg = (list) => list.reduce((a, b) => a + b, 0) / Math.max(list.length, 1);
        const early = avg(latencies.slice(0, quarter));
        const late = avg(latencies.slice(-quarter));
        const stored = (await t.list(db, 'users')).instances.length;
        const summary = `${ok}/${total} requests ok over ${seconds}s, latency early ${early.toFixed(1)} ms / late ${late.toFixed(1)} ms, ` +
            `${stored}/${inserted} inserts stored`;
        if (ok !== total || stored !== inserted) return fail(summary);
        if (late > early * 5 + 50) return warn(`Latency drift detected: ${summary}`);
        return pass(summary);
    });
}

async function suiteConsistency(t) {
    t.suite('CONSISTENCY TESTS');
    const db = await t.createDb('consistency_test');
    if (!db) { t.setupFailure('consistency tests', INTEGRITY); return; }
    const created = await t.createCollection(db, 'counter', [F('name', 'string'), F('value', 'int')]);
    if (!created) { t.setupFailure('consistency collection', INTEGRITY); return; }

    const WORKERS = 10;
    const INCREMENTS = 10;
    const updateUrl = (id) => `/api/databases/${db}/collections/counter/instances/${id}`;

    const increment = async (id) => {
        const current = await t.list(db, 'counter', `_id:${id}`);
        if (current.instances.length !== 1) return false;
        const response = await t.client.request('PUT', updateUrl(id), JSON.stringify({ value: current.instances[0].value + 1 }));
        const json = parseJson(response.body);
        return Boolean(json && json.success === true);
    };

    const privateIds = [];
    for (let w = 0; w < WORKERS; w++) {
        const result = await t.insert(db, 'counter', { name: `private${w}`, value: 0 });
        if (result.ok) privateIds.push(result.id);
    }

    await t.check('CONSISTENCY 1: Counter increment under load (per-worker counters)', INTEGRITY, true, async () => {
        if (privateIds.length !== WORKERS) return fail('Failed to create counters');
        await Promise.all(privateIds.map(async (id) => {
            for (let k = 0; k < INCREMENTS; k++) await increment(id);
        }));
        const listed = await t.list(db, 'counter');
        const counters = listed.instances.filter((i) => String(i.name).startsWith('private'));
        const sum = counters.reduce((acc, i) => acc + i.value, 0);
        const allEqual = counters.every((i) => i.value === INCREMENTS);
        return allEqual && sum === WORKERS * INCREMENTS && counters.length === WORKERS
            ? pass(`Counter consistency maintained: total ${sum}/${WORKERS * INCREMENTS}`)
            : fail(`Counter inconsistent: total ${sum}, values ${counters.map((i) => i.value).join(',')}`);
    });

    await t.check('CONSISTENCY 2: Concurrent updates on one instance merge without loss', INTEGRITY, true, async () => {
        const result = await t.insert(db, 'counter', { name: 'merge', value: 0 });
        if (!result.ok) return fail('Insert failed');
        const id = result.id;
        await Promise.all(Array.from({ length: 20 }, (_, i) =>
            t.client.request('PUT', updateUrl(id), JSON.stringify({ [`f${i}`]: i }))));
        const listed = await t.list(db, 'counter', `_id:${id}`);
        if (listed.instances.length !== 1) return fail(`Expected 1 instance, got ${listed.instances.length}`);
        const instance = listed.instances[0];
        const missing = [];
        for (let i = 0; i < 20; i++) if (instance[`f${i}`] !== i) missing.push(`f${i}`);
        return missing.length === 0 && instance._id === id && instance.name === 'merge'
            ? pass('All 20 concurrent field updates preserved, identity intact')
            : fail(`Lost updates: ${missing.join(',')}`);
    });

    await t.check('CONSISTENCY 3: Shared counter read-modify-write (no atomic increment in API)', INTEGRITY, false, async () => {
        const result = await t.insert(db, 'counter', { name: 'shared', value: 0 });
        if (!result.ok) return fail('Insert failed');
        const id = result.id;
        await Promise.all(Array.from({ length: WORKERS }, async () => {
            for (let k = 0; k < INCREMENTS; k++) await increment(id);
        }));
        const listed = await t.list(db, 'counter', `_id:${id}`);
        const value = listed.instances.length === 1 ? listed.instances[0].value : -1;
        if (listed.instances.length !== 1) return fail(`Expected 1 instance, got ${listed.instances.length}`);
        return value === WORKERS * INCREMENTS
            ? pass(`Counter consistent: ${value}`)
            : warn(`Lost updates: ${value}/${WORKERS * INCREMENTS} (expected: each PUT is atomic but a client-side read-modify-write is not isolated)`);
    });

    await t.check('CONSISTENCY 4: Instance count unchanged by updates (no duplication)', INTEGRITY, true, async () => {
        const listed = await t.list(db, 'counter');
        const ids = new Set(listed.instances.map((i) => i._id));
        const expected = WORKERS + 2;
        return listed.instances.length === expected && ids.size === expected
            ? pass(`${expected} instances, all unique`) : fail(`Expected ${expected}, got ${listed.instances.length} (${ids.size} unique)`);
    });
}

async function suiteFaultInjection(t) {
    t.suite('FAULT INJECTION TESTS');
    const db = await t.createDb('fault_test');
    if (!db) { t.setupFailure('fault injection tests', SECURITY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('fault injection collection', SECURITY); return; }
    const instancesUrl = t.instancesPath(db, 'users');

    const faultCheck = (description, body, contentType = 'application/json', method = 'POST', url = instancesUrl) =>
        t.check(description, SECURITY, true, async () => {
            const response = await t.client.request(method, url, body, contentType);
            const json = parseJson(response.body);
            const extra = { method, endpoint: short(url, 200), httpStatus: response.statusCode };
            if (response.statusCode === 0) return fail(`No response: ${response.error}`, extra);
            if (response.statusCode === 400 || response.statusCode === 500) return pass(`Server rejected input (HTTP ${response.statusCode})`, extra);
            if (!json || !('success' in json)) return fail(`Malformed response: ${short(response.body, 150)}`, extra);
            return pass(json.success === false
                ? `Server rejected input: ${json.error}`
                : 'Server accepted the input as a document (wrapped as data), stayed healthy', extra);
        });

    await faultCheck('FAULT 1: Malformed JSON with control characters (NUL byte)', '{"name":"Test\u0000User","age":30}');
    await faultCheck('FAULT 2: Truncated JSON body', '{"name":"Test');
    await faultCheck('FAULT 3: Binary garbage body', Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81, 0xc3, 0x28]));
    await faultCheck('FAULT 4: Valid JSON with wrong content-type', '{"name":"Typed","age":5}', 'text/plain');
    await faultCheck('FAULT 5: PUT without body', null, 'application/json', 'PUT', `${instancesUrl}/00000000-0000-0000-0000-000000000000`);
    await faultCheck('FAULT 6: Deeply nested JSON', `{"name":"Nested","data":${'['.repeat(200)}${']'.repeat(200)}}`);

    await t.check('FAULT 7: Server still healthy after all injected faults', SECURITY, true, async () => {
        const databases = await t.listDatabases();
        const listedDb = databases && databases.includes(db);
        const healthy = await t.insert(db, 'users', { name: 'Healthy After Faults', age: 1 });
        return listedDb && healthy.ok ? pass('Server responsive and accepting valid writes') : fail('Server unhealthy after fault injection');
    });
}

function abortedRequest(client, urlPath) {
    if (client.isRedis) return client.abortedRequest();
    return new Promise((resolve) => {
        const request = http.request({
            host: client.host, port: client.port, method: 'POST', path: urlPath,
            headers: { 'Content-Type': 'application/json', 'Content-Length': 1000 }, agent: false
        });
        request.on('error', () => resolve());
        request.write('{"name":"aborted');
        setTimeout(() => {
            request.destroy();
            resolve();
        }, 10);
    });
}

async function suiteChaos(t) {
    t.suite('CHAOS ENGINEERING TESTS - random failures and partial outages');
    const db = await t.createDb('chaos_test');
    if (!db) { t.setupFailure('chaos tests', RECOVERY); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('chaos collection', RECOVERY); return; }

    await t.check('CHAOS 1: Simulated network latency (random delays, mixed operations)', RECOVERY, false, async () => {
        let ok = 0;
        const total = 60;
        const tasks = [];
        let inserted = 0;
        for (let i = 0; i < total; i++) {
            tasks.push((async () => {
                await sleep(Math.floor(Math.random() * 40));
                if (i % 3 === 0) {
                    const listed = await t.list(db, 'users');
                    if (listed.ok) ok++;
                } else {
                    const result = await t.insert(db, 'users', { name: `Jitter${i}`, age: i });
                    if (result.ok) {
                        ok++;
                        inserted++;
                    }
                }
            })());
        }
        await Promise.all(tasks);
        const stored = (await t.list(db, 'users')).instances.length;
        return ok === total && stored === inserted
            ? pass(`${ok}/${total} operations ok, ${stored} records stored`)
            : fail(`${ok}/${total} ok, stored ${stored} vs inserted ${inserted}`);
    });

    await t.check('CHAOS 2: Aborted connections (25 half-sent requests) do not harm the server', RECOVERY, true, async () => {
        const before = (await t.list(db, 'users')).instances.length;
        for (let i = 0; i < 25; i++) await abortedRequest(t.client, t.instancesPath(db, 'users'));
        await sleep(100);
        const alive = await t.listDatabases();
        const after = (await t.list(db, 'users')).instances.length;
        if (!alive) return fail('Server unresponsive after aborted connections');
        return after === before ? pass('Server alive, no partial records stored') : fail(`Record count changed ${before} -> ${after}`);
    });

    await t.check('CHAOS 3: Concurrent barrage of valid and invalid requests', RECOVERY, true, async () => {
        const before = (await t.list(db, 'users')).instances.length;
        let validOk = 0;
        let invalidHandled = 0;
        const tasks = [];
        for (let i = 0; i < 100; i++) {
            tasks.push((async () => {
                const kind = i % 4;
                if (kind === 0 || kind === 1) {
                    const result = await t.insert(db, 'users', { name: `Barrage${i}`, age: i });
                    if (result.ok) validOk++;
                } else if (kind === 2) {
                    const response = await t.client.request('POST', '/api/databases', '{bad json');
                    if (parseJson(response.body) && parseJson(response.body).success === false) invalidHandled++;
                } else {
                    const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: 'bad/name' }));
                    if (parseJson(response.body) && parseJson(response.body).success === false) invalidHandled++;
                }
            })());
        }
        await Promise.all(tasks);
        const after = (await t.list(db, 'users')).instances.length;
        return after === before + validOk && validOk === 50 && invalidHandled === 50
            ? pass(`50 valid inserts stored, 50 invalid requests rejected`)
            : fail(`validOk=${validOk}, invalidHandled=${invalidHandled}, stored delta=${after - before}`);
    });

    await t.check('CHAOS 4: Server killed under load - acknowledged writes survive restart', RECOVERY, true, async () => {
        if (!t.server.managed) return skip('Requires a test-managed server (start without --url)');
        const before = (await t.list(db, 'users')).instances.length;
        let stop = false;
        let attempted = 0;
        let acked = 0;
        const workers = Array.from({ length: 5 }, (_, w) => (async () => {
            let i = 0;
            while (!stop) {
                attempted++;
                const result = await t.insert(db, 'users', { name: `Chaos${w}_${i++}`, age: 1 });
                if (result.ok) acked++;
                else await sleep(5);
            }
        })());
        await sleep(300);
        await t.server.kill();
        stop = true;
        await Promise.all(workers);
        const restarted = await t.server.start();
        if (!restarted) return fail('Server failed to restart after chaos kill');
        const after = (await t.list(db, 'users')).instances.length;
        const delta = after - before;
        if (delta < acked) return fail(`Acknowledged writes lost: stored ${delta} < acked ${acked}`);
        if (delta > attempted) return fail(`More records than attempted writes: ${delta} > ${attempted}`);
        return pass(`stored ${delta} >= acknowledged ${acked}, attempted ${attempted}`);
    });

    await t.check('CHAOS 5: Server fully functional after chaos', RECOVERY, true, async () => {
        const result = await t.insert(db, 'users', { name: 'Post Chaos', age: 7 });
        const listed = await t.list(db, 'users', 'name:Post Chaos');
        return result.ok && listed.instances.length === 1 ? pass('Reads and writes work') : fail('Server not functional after chaos');
    });
}

async function suiteBoundaryExtreme(t) {
    t.suite('EXTREME BOUNDARY TESTS');
    const db = await t.createDb('boundary_test');
    if (!db) { t.setupFailure('boundary tests', PERFORMANCE); return; }
    const created = await t.createCollection(db, 'users', [F('name', 'string', true), F('age', 'int')]);
    if (!created) { t.setupFailure('boundary collection', PERFORMANCE); return; }

    await t.check('BOUNDARY 1: Maximum field count (128 fields)', PERFORMANCE, false, async () => {
        const document = {};
        for (let i = 0; i < 128; i++) document[`field${i}`] = `value${i}`;
        const result = await t.insert(db, 'users', document);
        if (!result.ok) return warn(`Server failed with 128 fields: ${short(result.resp.body, 150)}`);
        const listed = await t.list(db, 'users', `_id:${result.id}`);
        const stored = listed.instances.length === 1 && listed.instances[0].field127 === 'value127';
        return stored ? pass('Server handled 128 fields and returned them intact') : fail('128-field record not retrievable');
    });

    await t.check('BOUNDARY 2: Very large JSON (1MB)', PERFORMANCE, false, async () => {
        let data = '';
        for (let i = 0; i < 1024 * 1024; i++) data += String.fromCharCode(65 + (i % 26));
        const response = await t.client.request('POST', t.instancesPath(db, 'users'), JSON.stringify({ name: 'Huge', data }));
        const json = parseJson(response.body);
        if (!(json && json.success === true)) return warn(`Server rejected 1MB JSON (HTTP ${response.statusCode})`);
        const listed = await t.list(db, 'users', `_id:${json.id}`);
        const intact = listed.instances.length === 1 && listed.instances[0].data && listed.instances[0].data.length === data.length;
        return intact ? pass('Server handled 1MB JSON and returned it intact') : fail('1MB record not retrievable intact');
    });

    await t.check('BOUNDARY 3: Database name of 255 characters is accepted', EDGE, false, async () => {
        const name = 'b'.repeat(255);
        t.track(name);
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name }));
        const json = parseJson(response.body);
        return json && json.success === true ? pass('255-char name accepted') : warn(`255-char name rejected: ${short(response.body, 150)}`);
    });

    await t.check('BOUNDARY 4: Database name of 256 characters is rejected', EDGE, true, async () => {
        const response = await t.client.request('POST', '/api/databases', JSON.stringify({ name: 'c'.repeat(256) }));
        const json = parseJson(response.body);
        return json && json.success === false ? pass(`Rejected: ${json.error}`) : fail(`Not rejected: ${short(response.body, 150)}`);
    });

    await t.check('BOUNDARY 5: Unicode data round trip', EDGE, false, async () => {
        const name = 'Zoë 日本語 😀';
        const result = await t.insert(db, 'users', { name, age: 42 });
        if (!result.ok) return warn(`Unicode insert failed: ${short(result.resp.body, 150)}`);
        const byId = await t.list(db, 'users', `_id:${result.id}`);
        const byName = await t.list(db, 'users', `name:${name}`);
        return byId.instances.length === 1 && byId.instances[0].name === name && byName.instances.length >= 1
            ? pass('Unicode stored, read and queried intact') : warn('Unicode round trip mismatch');
    });

    await t.check('BOUNDARY 6: Empty-object and minimal documents', EDGE, false, async () => {
        const minimal = await t.insert(db, 'users', { x: 1 });
        const empty = await t.insert(db, 'users', {});
        return minimal.ok ? pass(`Minimal document accepted; empty object ${empty.ok ? 'accepted' : 'handled'}`) : warn('Minimal document rejected');
    });
}

async function runLevel3(t) {
    await suiteStress(t);
    await suiteCorruption(t);
    await suiteMixedWorkload(t);
    await suiteLongRunning(t);
    await suiteConsistency(t);
    await suiteFaultInjection(t);
    await suiteChaos(t);
    await suiteBoundaryExtreme(t);
}

// ==================== LEVEL 4 SUITE (THROUGHPUT - only runs with --reqs) ====================

const THROUGHPUT_LATENCY_SAMPLE_CAP = 200000;
const THROUGHPUT_DATASET_SIZE = 200;

function throughputNowMs() {
    return Number(process.hrtime.bigint()) / 1e6;
}

function throughputRound(value, decimals = 2) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

function throughputFormat(value) {
    return Number(value || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function throughputPercentile(sorted, fraction) {
    if (sorted.length === 0) return 0;
    const index = Math.ceil(fraction * sorted.length) - 1;
    return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function throughputDescribeFailures(failures) {
    const entries = Object.entries(failures);
    if (entries.length === 0) return 'none';
    return entries.map(([reason, count]) => `${reason} x${count}`).join('; ');
}

// Closed-loop load: `workers` concurrent clients send requests back to back for `seconds`.
// Only requests that complete before the deadline are counted.
async function runThroughputPhase(t, label, workers, seconds, buildRequest) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: workers });
    const buckets = new Array(Math.max(1, Math.ceil(seconds))).fill(0);
    const samples = [];
    const failures = {};
    const stats = { ok: 0, failed: 0, sum: 0, min: Infinity, max: 0 };
    const startedAt = throughputNowMs();
    const deadline = startedAt + seconds * 1000;
    let lastReported = 0;

    const progress = setInterval(() => {
        const elapsed = Math.floor((throughputNowMs() - startedAt) / 1000);
        if (elapsed >= 5 && elapsed % 5 === 0 && elapsed !== lastReported && elapsed < seconds) {
            lastReported = elapsed;
            const current = buckets[Math.min(buckets.length - 1, elapsed - 1)];
            t.out(`${t.c.yellow}    ... ${String(elapsed).padStart(3)}s  ${throughputFormat(current)} req/s now | ` +
                `${throughputFormat(stats.ok)} ok, ${throughputFormat(stats.failed)} failed so far${t.c.reset}`);
        }
    }, 250);

    const worker = async (workerId) => {
        let counter = 0;
        while (throughputNowMs() < deadline) {
            const spec = buildRequest(workerId, counter++);
            const began = throughputNowMs();
            const response = await t.client.request(
                spec.method, spec.path, spec.body === undefined ? null : spec.body, 'application/json', { agent }
            );
            const finished = throughputNowMs();
            if (finished > deadline) break;

            if (response.statusCode === 200 && response.body.includes('"success":true')) {
                const latency = finished - began;
                stats.ok++;
                stats.sum += latency;
                if (latency < stats.min) stats.min = latency;
                if (latency > stats.max) stats.max = latency;
                buckets[Math.min(buckets.length - 1, Math.floor((finished - startedAt) / 1000))]++;

                if (samples.length < THROUGHPUT_LATENCY_SAMPLE_CAP) {
                    samples.push(latency);
                } else {
                    const slot = Math.floor(Math.random() * stats.ok);
                    if (slot < THROUGHPUT_LATENCY_SAMPLE_CAP) samples[slot] = latency;
                }
            } else {
                stats.failed++;
                let reason = response.statusCode === 0
                    ? `connection error: ${response.error}`
                    : `HTTP ${response.statusCode}: ${short(response.body, 80)}`;
                if (!(reason in failures) && Object.keys(failures).length >= 10) reason = 'other';
                failures[reason] = (failures[reason] || 0) + 1;
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: workers }, (_, workerId) => worker(workerId)));
    } finally {
        clearInterval(progress);
        agent.destroy();
    }

    const sorted = samples.slice().sort((a, b) => a - b);
    const total = stats.ok + stats.failed;
    const wholeSeconds = Math.floor(seconds) > 0 ? buckets.slice(0, Math.floor(seconds)) : buckets;

    return {
        phase: label,
        durationSeconds: seconds,
        workers,
        totalRequests: total,
        successful: stats.ok,
        failed: stats.failed,
        requestsPerSecond: throughputRound(stats.ok / seconds),
        attemptedPerSecond: throughputRound(total / seconds),
        peakRequestsPerSecond: Math.max(...wholeSeconds),
        lowestRequestsPerSecond: Math.min(...wholeSeconds),
        latencyMs: {
            min: stats.ok > 0 ? throughputRound(stats.min, 3) : 0,
            avg: stats.ok > 0 ? throughputRound(stats.sum / stats.ok, 3) : 0,
            p50: throughputRound(throughputPercentile(sorted, 0.5), 3),
            p95: throughputRound(throughputPercentile(sorted, 0.95), 3),
            p99: throughputRound(throughputPercentile(sorted, 0.99), 3),
            max: throughputRound(stats.max, 3)
        },
        perSecond: buckets,
        failures
    };
}

function printThroughputPhase(t, result) {
    const { c } = t;
    const latency = result.latencyMs;
    t.out(`${c.green}${c.bold}    => ${throughputFormat(result.requestsPerSecond)} req/s${c.reset}` +
        `${c.green}   (${throughputFormat(result.successful)} ok, ${throughputFormat(result.failed)} failed, ` +
        `avg ${latency.avg} ms, p99 ${latency.p99} ms)${c.reset}`);
    if (result.failed > 0) {
        t.out(`${c.yellow}    Failures: ${throughputDescribeFailures(result.failures)}${c.reset}`);
    }
}

function throughputTableLines(throughput, includeHistory = false) {
    if (!throughput || throughput.phases.length === 0) return ['(no throughput phase was executed)'];

    const lines = [];
    lines.push(`Duration per phase: ${throughput.durationSeconds}s | Concurrent workers: ${throughput.workers} | ` +
        `Server: ${throughput.serverUrl}`);
    lines.push(
        'Phase'.padEnd(10) + 'req/s'.padStart(12) + 'peak'.padStart(12) + 'lowest'.padStart(12) +
        'ok'.padStart(12) + 'failed'.padStart(10) + 'avg ms'.padStart(10) + 'p50'.padStart(9) +
        'p95'.padStart(9) + 'p99'.padStart(9) + 'max'.padStart(10)
    );
    for (const phase of throughput.phases) {
        lines.push(
            phase.phase.padEnd(10) +
            throughputFormat(phase.requestsPerSecond).padStart(12) +
            throughputFormat(phase.peakRequestsPerSecond).padStart(12) +
            throughputFormat(phase.lowestRequestsPerSecond).padStart(12) +
            throughputFormat(phase.successful).padStart(12) +
            throughputFormat(phase.failed).padStart(10) +
            throughputFormat(phase.latencyMs.avg).padStart(10) +
            throughputFormat(phase.latencyMs.p50).padStart(9) +
            throughputFormat(phase.latencyMs.p95).padStart(9) +
            throughputFormat(phase.latencyMs.p99).padStart(9) +
            throughputFormat(phase.latencyMs.max).padStart(10)
        );
    }

    if (includeHistory) {
        lines.push('');
        lines.push('Requests completed per second (second by second):');
        for (const phase of throughput.phases) {
            lines.push(`  ${phase.phase.padEnd(10)} ${phase.perSecond.join(' ')}`);
        }
    }
    return lines;
}

// Compact colored table for the console: the req/s cell is the highlighted value.
function throughputSummaryTable(t, throughput) {
    const { c } = t;
    const phases = throughput ? throughput.phases : [];
    if (phases.length === 0) return [`${c.yellow}(no throughput phase was executed)${c.reset}`];

    const hi = c.reset ? '\x1b[1;97;42m' : '';
    const widths = [10, 16, 24, 8, 14];
    const maxRps = Math.max(...phases.map((p) => p.requestsPerSecond), 1);
    const border = (left, mid, right) =>
        `${c.cyan}${left}${widths.map((w) => '─'.repeat(w + 2)).join(mid)}${right}${c.reset}`;
    const bar = `${c.cyan}│${c.reset}`;
    const row = (cells) => `${bar} ${cells.join(` ${bar} `)} ${bar}`;

    const lines = [];
    lines.push(border('┌', '┬', '┐'));
    lines.push(row([
        `${c.bold}${'PHASE'.padEnd(widths[0])}${c.reset}`,
        `${c.bold}${'REQ/S'.padStart(widths[1])}${c.reset}`,
        `${c.bold}${'COMPARISON'.padEnd(widths[2])}${c.reset}`,
        `${c.bold}${'FAILED'.padStart(widths[3])}${c.reset}`,
        `${c.bold}${'AVG LATENCY'.padStart(widths[4])}${c.reset}`
    ]));
    lines.push(border('├', '┼', '┤'));
    for (const phase of phases) {
        const filled = Math.max(phase.requestsPerSecond > 0 ? 1 : 0, Math.round((phase.requestsPerSecond / maxRps) * widths[2]));
        const failedColor = phase.failed > 0 ? c.red : c.green;
        lines.push(row([
            `${c.bold}${phase.phase.padEnd(widths[0])}${c.reset}`,
            `${hi}${throughputFormat(phase.requestsPerSecond).padStart(widths[1])}${c.reset}`,
            `${c.green}${'█'.repeat(filled)}${c.reset}${' '.repeat(widths[2] - filled)}`,
            `${failedColor}${throughputFormat(phase.failed).padStart(widths[3])}${c.reset}`,
            `${c.cyan}${(`${phase.latencyMs.avg} ms`).padStart(widths[4])}${c.reset}`
        ]));
    }
    lines.push(border('└', '┴', '┘'));
    return lines;
}

async function suiteThroughput(t) {
    t.suite('THROUGHPUT TEST - how many requests per second the database can process');
    const seconds = t.opts.reqsDuration;
    const workers = t.opts.reqsWorkers;

    t.throughput = {
        durationSeconds: seconds,
        workers,
        datasetSize: THROUGHPUT_DATASET_SIZE,
        serverUrl: t.opts.url,
        phases: []
    };

    const db = await t.createDb('throughput_test');
    if (!db) { t.setupFailure('throughput tests', PERFORMANCE); return; }
    const okInsert = await t.createCollection(db, 'insert_bench', [F('name', 'string', true), F('age', 'int')]);
    const okRead = await t.createCollection(db, 'read_bench', [F('name', 'string', true), F('age', 'int')]);
    const okMixed = await t.createCollection(db, 'mixed_bench', [F('name', 'string', true), F('age', 'int')]);
    if (!okInsert || !okRead || !okMixed) { t.setupFailure('throughput collections', PERFORMANCE); return; }

    for (let i = 0; i < THROUGHPUT_DATASET_SIZE; i++) {
        await t.insert(db, 'read_bench', { name: `ReadUser${i}`, age: 20 + (i % 50) });
        await t.insert(db, 'mixed_bench', { name: `MixedUser${i}`, age: 20 + (i % 50) });
    }

    const insertPath = t.instancesPath(db, 'insert_bench');
    const mixedInsertPath = t.instancesPath(db, 'mixed_bench');
    const readQuery = (worker, i) => `age:${20 + ((worker + i) % 50)}`;

    const phases = [
        {
            label: 'BASELINE',
            description: 'THROUGHPUT 1: Server baseline - GET /health (no database work)',
            probe: true,
            build: () => ({ method: 'GET', path: '/health' })
        },
        {
            label: 'INSERT',
            description: 'THROUGHPUT 2: Insert throughput - POST .../instances',
            build: (worker, i) => ({
                method: 'POST',
                path: insertPath,
                body: JSON.stringify({ name: `Bench${worker}_${i}`, age: 20 + (i % 50) })
            })
        },
        {
            label: 'READ',
            description: `THROUGHPUT 3: Read throughput - GET .../instances?query=age:X (${THROUGHPUT_DATASET_SIZE} records)`,
            build: (worker, i) => ({
                method: 'GET',
                path: t.instancesPath(db, 'read_bench', readQuery(worker, i))
            })
        },
        {
            label: 'MIXED',
            description: 'THROUGHPUT 4: Mixed throughput - 70% queries / 30% inserts',
            build: (worker, i) => (i % 10 < 7)
                ? { method: 'GET', path: t.instancesPath(db, 'mixed_bench', readQuery(worker, i)) }
                : {
                    method: 'POST',
                    path: mixedInsertPath,
                    body: JSON.stringify({ name: `Mixed${worker}_${i}`, age: 20 + (i % 50) })
                }
        }
    ];

    const selectedSteps = t.opts.reqsSteps || null;
    for (const phase of phases) {
        if (selectedSteps && !selectedSteps.includes(phases.indexOf(phase) + 1)) continue;
        await t.check(phase.description, PERFORMANCE, false, async () => {
            if (phase.probe) {
                const probe = await t.client.request('GET', '/health');
                if (!(probe.statusCode === 200 && probe.body.includes('"success":true'))) {
                    return skip('GET /health is not available on this server');
                }
            }

            t.out(`\n${t.c.bold}  [${phases.indexOf(phase) + 1}/${phases.length}] ${phase.label} - ` +
                `${phase.description.replace(/^THROUGHPUT \d+: /, '')}${t.c.reset}`);
            t.out(`${t.c.yellow}    running for ${seconds}s with ${workers} concurrent workers...${t.c.reset}`);
            const result = await runThroughputPhase(t, phase.label, workers, seconds, phase.build);
            t.throughput.phases.push(result);
            printThroughputPhase(t, result);

            const total = result.successful + result.failed;
            const failureRate = total > 0 ? result.failed / total : 1;
            const summary = `${throughputFormat(result.requestsPerSecond)} req/s avg, peak ` +
                `${throughputFormat(result.peakRequestsPerSecond)}, ${result.successful} ok / ${result.failed} failed, ` +
                `latency avg ${result.latencyMs.avg} ms p99 ${result.latencyMs.p99} ms`;

            if (result.successful === 0) {
                return fail(`No successful requests (${throughputDescribeFailures(result.failures)})`, { critical: true });
            }
            if (failureRate > 0.05) {
                return fail(`${(failureRate * 100).toFixed(1)}% of requests failed: ${summary}`);
            }
            if (result.failed > 0) {
                return warn(`${result.failed} requests failed: ${summary}`);
            }
            return pass(summary);
        });
    }

    // the final colored table is printed once, at the very end, by printFinalResults
}

async function runLevel4(t) {
    await suiteThroughput(t);
}

const LEVEL_RUNNERS = { 1: runLevel1, 2: runLevel2, 3: runLevel3, 4: runLevel4 };

// ==================== PUBLIC STATIC API ====================

class SyDBApiTest {
    static get LEVELS() {
        return { 1: LEVEL_NAMES[1], 2: LEVEL_NAMES[2], 3: LEVEL_NAMES[3] };
    }

    static get CATEGORIES() {
        return { ...CATEGORY };
    }

    static normalizeOptions(options = {}) {
        const input = options || {};
        const level = [1, 2, 3].includes(Number(input.level)) ? Number(input.level) : 1;
        const urlExplicit = typeof input.url === 'string' && input.url.length > 0;
        const managedPort = Number.isInteger(Number(input.port)) && Number(input.port) > 0 ? Number(input.port) : DEFAULT_MANAGED_PORT;
        let url = urlExplicit ? input.url : `http://localhost:${managedPort}`;
        if (!/^https?:\/\//.test(url)) url = `http://${url}`;
        url = url.replace(/\/+$/, '');
        const parsed = new URL(url);
        const longDuration = Number.isFinite(Number(input.longDuration)) ? Number(input.longDuration) : 30;

        return {
            level,
            all: Boolean(input.all),
            managed: Boolean(input.managed),
            verbose: Boolean(input.verbose),
            url,
            urlExplicit,
            host: parsed.hostname,
            port: Number(parsed.port) || 80,
            baseDir: input.baseDir || DEFAULT_BASE_DIR,
            baseDirExplicit: Boolean(input.baseDir),
            sydbPath: path.resolve(input.sydbPath || path.join(THIS_DIR, 'JS_SyDB.js')),
            log: Boolean(input.log),
            logFile: typeof input.log === 'string' ? path.resolve(input.log) : null,
            output: Boolean(input.output),
            outputFile: typeof input.output === 'string' ? path.resolve(input.output) : null,
            keep: Boolean(input.keep),
            reqs: Boolean(input.reqs),
            long: input.long !== undefined && input.long !== null && input.long !== false,
            longMinutes: (typeof input.long !== 'boolean' && Number.isFinite(Number(input.long)) && Number(input.long) > 0)
                ? Number(input.long) : null,
            reqsDuration: Number.isFinite(Number(input.reqsDuration)) && Number(input.reqsDuration) > 0 ? Number(input.reqsDuration) : 10,
            reqsWorkers: Number.isInteger(Number(input.reqsWorkers)) && Number(input.reqsWorkers) > 0 ? Number(input.reqsWorkers) : 50,
            reqsSteps: (() => {
                const raw = input.reqsSteps;
                if (raw === undefined || raw === null || raw === false) return null;
                const digits = Array.isArray(raw) ? raw.map(Number) : String(raw).split('').map(Number);
                const steps = [...new Set(digits.filter((n) => [1, 2, 3, 4].includes(n)))].sort((a, b) => a - b);
                return steps.length > 0 ? steps : null;
            })(),
            longDuration,
            color: input.color === undefined ? Boolean(process.stdout.isTTY) : Boolean(input.color),
            silent: Boolean(input.silent),
            timeoutMs: Number.isFinite(Number(input.timeoutMs)) ? Number(input.timeoutMs) : 30000
        };
    }

    // Runs the selected level (default 1) or all levels when options.all is true. Returns the JSON report.
    static async run(options = {}) {
        if (options && options.dual) return SyDBApiTest.runDual(options);
        const opts = applyRedisOptions(SyDBApiTest.normalizeOptions(redisSafeOptions(options)), options);
        const levels = opts.reqs ? [4] : (opts.all ? [1, 2, 3] : [opts.level]);
        if (!opts.long) {
            const run = new TestRun(opts);
            return run.execute(levels);
        }

        // --long: repeat the whole selected run, saving every iteration in the global results directory
        const c = makePalette(opts.color);
        const deadline = opts.longMinutes ? Date.now() + opts.longMinutes * 60000 : Infinity;
        const files = [];
        let iteration = 0;
        let report = null;
        let anyFailure = false;
        while (true) {
            iteration++;
            if (!opts.silent) {
                console.log(`${c.cyan}${c.bold}\n>>> LONG MODE - iteration ${iteration} (${resultTypeOf(opts)}), ` +
                    `${opts.longMinutes ? `${opts.longMinutes} min limit` : 'until Ctrl+C'}${c.reset}`);
            }
            report = await new TestRun(opts).execute(levels);
            if (report.summary.exitCode !== 0) anyFailure = true;
            const file = saveGlobalResult(opts, report, iteration);
            if (file) {
                files.push(file);
                if (!opts.silent) console.log(`${c.green}Iteration ${iteration} saved to ${file}${c.reset}`);
            } else if (!opts.silent) {
                console.log(`${c.red}Could not save iteration ${iteration} to ${globalResultsDir()}${c.reset}`);
            }
            if (Date.now() >= deadline) break;
            await sleep(1000);
        }
        report.long = { iterations: iteration, resultsDir: globalResultsDir(), files };
        if (anyFailure) report.summary.exitCode = 1;
        if (!opts.silent) console.log(`${c.cyan}${c.bold}\nLong mode finished: ${iteration} iteration(s). View with --view${c.reset}\n`);
        return report;
    }

    // --dual: the --reqs throughput test with --long by default. In every iteration the SyDB server (C or Node.js,
    // identified automatically) and Redis run the very same steps one after the other; ONE result of type "dual" is
    // saved per iteration, holding the req/s of both and the % of difference of each step (shown by --view).
    static async runDual(options = {}) {
        const input = options || {};
        const color = input.color === undefined ? Boolean(process.stdout.isTTY) : Boolean(input.color);
        const silent = Boolean(input.silent);
        const c = makePalette(color);
        const once = input.long === false;
        const longMinutes = (!once && typeof input.long !== 'boolean' && Number.isFinite(Number(input.long)) && Number(input.long) > 0)
            ? Number(input.long) : null;
        const suffixed = (value, label) => (typeof value === 'string' ? value.replace(/(\.[^./\\]*)?$/, `.${label}$1`) : value);

        const shared = { ...input, reqs: true, dual: false, long: false };
        // --url / --port / --managed / --base-dir refer to the SyDB server; Redis uses its own --redis-* options
        const sydbInput = {
            ...shared,
            redis: false,
            redisUrl: undefined,
            redisHost: undefined,
            redisPort: undefined,
            redisPassword: undefined,
            log: suffixed(input.log, 'sydb'),
            output: suffixed(input.output, 'sydb')
        };
        const redisInput = {
            ...shared,
            redis: true,
            url: undefined,
            port: undefined,
            log: suffixed(input.log, 'redis'),
            output: suffixed(input.output, 'redis')
        };

        const deadline = longMinutes ? Date.now() + longMinutes * 60000 : Infinity;
        const files = [];
        let iteration = 0;
        let sydbReport = null;
        let redisReport = null;
        let comparison = null;
        let anyFailure = false;
        while (true) {
            iteration++;
            if (!silent) {
                console.log(`${c.cyan}${c.bold}\n>>> DUAL MODE - iteration ${iteration}: SyDB vs Redis (--reqs), ` +
                    `${once ? 'single iteration' : (longMinutes ? `${longMinutes} min limit` : 'until Ctrl+C')}${c.reset}`);
            }

            sydbReport = await SyDBApiTest.run(sydbInput);
            if (sydbReport.run.fatalError) {
                anyFailure = true;
                if (!silent) console.log(`${c.red}Dual mode stopped: SyDB server unavailable (${sydbReport.run.fatalError})${c.reset}`);
                break;
            }
            redisReport = await SyDBApiTest.run(redisInput);
            if (redisReport.run.fatalError) {
                anyFailure = true;
                if (!silent) console.log(`${c.red}Dual mode stopped: Redis unavailable (${redisReport.run.fatalError})${c.reset}`);
                break;
            }

            comparison = dualComparison(sydbReport, redisReport);
            if (!silent) {
                console.log('');
                for (const line of dualComparisonLines(c, comparison)) console.log(line);
                console.log('');
            }
            if (sydbReport.summary.exitCode !== 0 || redisReport.summary.exitCode !== 0) anyFailure = true;

            const file = saveGlobalResult({ dual: true }, sydbReport, iteration, dualRecordExtra(sydbReport, redisReport, comparison));
            if (file) {
                files.push(file);
                if (!silent) console.log(`${c.green}Iteration ${iteration} saved to ${file}${c.reset}`);
            } else if (!silent) {
                console.log(`${c.red}Could not save iteration ${iteration} to ${globalResultsDir()}${c.reset}`);
            }

            if (once || Date.now() >= deadline) break;
            await sleep(1000);
        }

        const report = sydbReport;
        report.long = { iterations: iteration, resultsDir: globalResultsDir(), files };
        report.dual = comparison;
        report.redis = redisReport;
        if (anyFailure) report.summary.exitCode = 1;
        if (!silent) console.log(`${c.cyan}${c.bold}\nDual mode finished: ${iteration} iteration(s). View with --view=dual${c.reset}\n`);
        return report;
    }

    static async runLevel1(options = {}) {
        return SyDBApiTest.run({ ...options, level: 1, all: false });
    }

    static async runLevel2(options = {}) {
        return SyDBApiTest.run({ ...options, level: 2, all: false });
    }

    static async runLevel3(options = {}) {
        return SyDBApiTest.run({ ...options, level: 3, all: false });
    }

    static async runAll(options = {}) {
        return SyDBApiTest.run({ ...options, all: true });
    }

    static help(programName = 'node test_sydb_api.js') {
        return [
            `SyDB API Test Suite v${TOOL_VERSION} - 100% HTTP API tests (no --api / --server flag needed)`,
            '',
            `Usage: ${programName} [OPTIONS]`,
            '',
            'TEST LEVELS (zero args runs level 1):',
            '  --level=1, -l 1     STANDARD (default): smoke, databases, collections, instances, commands,',
            '                      errors, security, schema, query language, integrity, edge cases,',
            '                      performance, basic concurrency',
            '  --level=2, -l 2     COMPREHENSIVE: high concurrency, durability & crash recovery,',
            '                      1000-record dataset, recovery & restart',
            '  --level=3, -l 3     EXTREME: stress, data corruption, mixed workload, long running,',
            '                      consistency, fault injection, chaos, extreme boundaries',
            '  --all, -a           Run levels 1, 2 and 3 in sequence',
            '',
            'THROUGHPUT TEST (runs on its own and replaces --level / --all):',
            '  --reqs[=SECONDS]    Measure how many requests per second the database processes (baseline, insert,',
            '                      read and mixed phases). SECONDS = duration of each phase (default 10).',
            '                      Combine with --output / --output=FILE to save the result in a file',
            '  --reqs-duration=S   Seconds per phase (same as --reqs=S)',
            '  --reqs-workers=N    Concurrent workers sending requests (default 50)',
            '  --reqsteps=NUMBERS  Run only some of the throughput steps: 1=BASELINE 2=INSERT 3=READ 4=MIXED',
            '                      e.g. --reqsteps=24 runs steps 2 and 4, --reqsteps=4 runs only step 4 (implies --reqs)',
            '',
            'LONG RUN (repeats whatever is selected: --reqs, --level=N or --all):',
            '  --long              Repeat all the steps again and again until Ctrl+C, saving each result',
            '  --long=MINUTES      Same, but stop starting new iterations after MINUTES minutes',
            '                      Results are saved one file per iteration in ~/.sydb_api_test/results',
            '                      (override with the SYDB_TEST_RESULTS_DIR environment variable)',
            '  --view[=TYPE]       List the saved results; TYPE filters: reqs, level1, level2, level3, all, dual',
            '                      On a terminal it opens an interactive viewer (frozen header, pagination,',
            '                      command prompt with auto refresh and clear-all: type h inside for help);',
            '                      it opens even with no saved results yet; piped output stays a plain table',
            '                      Every run detects the server type (C or NODEJS, same source as --monit) and the',
            '                      SERVER column of --view shows which SyDB produced each saved result',
            '',
            'DUAL TEST (SyDB vs Redis, runs the --reqs test with --long by default):',
            '  --dual[=MINUTES]    Repeats until Ctrl+C (or MINUTES minutes). In every iteration the SyDB server (C or',
            '                      NODEJS, identified automatically) and Redis run the same --reqs steps one after the',
            '                      other. ONE result (type "dual") is saved per iteration; --view / --view=dual shows the',
            '                      SyDB req/s of each step, the REDIS req/s of each step and the % of difference',
            '                      (SyDB - Redis) / Redis x 100 (+ = SyDB faster). Only --dual is needed to start it.',
            '                      --reqsteps=NUMBERS (1=BASELINE 2=INSERT 3=READ 4=MIXED), --reqs=SECONDS,',
            '                      --reqs-workers=N, --long=MINUTES, --log and --output still apply.',
            '                      --url / --port / --managed / --base-dir refer to the SyDB server; Redis uses',
            '                      --redis-url / --redis-host / --redis-port / --redis-password / --redis-bin',
            '                      (default redis://127.0.0.1:6379). With --managed both servers are started by the test.',
            `                      e.g. ${programName} --dual            ${programName} --dual --reqsteps=24 --reqs=5`,
            '',
            'OUTPUT:',
            '  --log[=FILE]        Write a JSON summary with numbered steps (default file name:',
            '                      sydb_api_test_log_<timestamp>.json in the current directory)',
            '  --output, -o        Write a plain-text file with the test result (all steps + final summary) in the',
            '                      current directory (sydb_api_test_result_<timestamp>.txt); works with any other args',
            '  --output=FILE       Same as --output but writes the result to FILE',
            '  --verbose, -v       Extremely detailed logging (requests, responses, server output)',
            '  --no-color          Disable ANSI colors',
            '',
            'SERVER:',
            '  (default)           Tests the SyDB server at http://localhost:8080. If nothing answers there the',
            '                      test fails with an explicit error (it never starts a server on its own).',
            '  --managed           Start an isolated managed SyDB server (JS_SyDB.js next to this file) when none',
            '                      answers, with SYDB_BASE_DIR=/tmp/sydb_test, and stop it at the end.',
            '                      Crash/restart, file header, stale-lock and corruption steps are enabled.',
            '  --url=URL           Test a server at another URL. Against an external server, crash/restart',
            '                      steps are skipped.',
            '  --port=N            Server port (default 8080)',
            '  --base-dir=PATH     Data directory used by the server (enables file-level checks, default /tmp/sydb_test)',
            '  --sydb=PATH         Path to JS_SyDB.js (default: next to this file)',
            '  --keep              Do not delete test databases / data directory at the end',
            '  --long-duration=S   Seconds for the level 3 long-running test (default 30, 0 disables)',
            '  --timeout=MS        Per-request timeout in milliseconds (default 30000)',
            '  --help, -h          Show this help message',
            '',
            'REDIS BACKEND (runs EXACTLY the same tests, levels and --reqs, but the database under test is Redis):',
            '  --redis[=URL]       Test Redis instead of SyDB. Works together with every other option (--level, --all,',
            '                      --reqs, --long, --view, --log, --output, --verbose, --managed, ...).',
            '                      Default server: redis://127.0.0.1:6379. URL = redis://[:PASSWORD@]HOST[:PORT]',
            '  --redis-url=URL     Same as --redis=URL',
            '  --redis-host=HOST   Redis host (default 127.0.0.1)',
            '  --redis-port=N      Redis port (default 6379). With --redis, --port=N and --url=URL also mean the Redis',
            '                      port / URL',
            '  --redis-password=PW Redis password (AUTH)',
            '  --redis-bin=PATH    redis-server binary used by --managed (default: redis-server in PATH). A managed',
            '                      Redis runs with AOF and fsync on every write so crash/restart steps are enabled.',
            '                      Steps that read SyDB data files (magic number, headers, stale lock, header corruption)',
            '                      are skipped, since Redis does not store SyDB files.',
            '',
            'EXAMPLES:',
            `  ${programName}                       # level 1 (standard)`,
            `  ${programName} --level=2             # comprehensive`,
            `  ${programName} --level=3 --long-duration=10`,
            `  ${programName} --all --log           # all levels + JSON log`,
            `  ${programName} --all --log=report.json --verbose`,
            `  ${programName} --reqs --output                  # throughput test, 10s per phase, result saved to a file`,
            `  ${programName} --reqs=30 --reqs-workers=100 --output=throughput.txt`,
            `  ${programName} --url=http://localhost:8080 --base-dir=/var/lib/sydb`,
            `  ${programName} --redis                          # level 1 over Redis`,
            `  ${programName} --redis --all --log --managed    # all levels over a private redis-server`,
            `  ${programName} --redis --reqs=30 --output       # requests per second over Redis`,
            `  ${programName} --redis=redis://:secret@10.0.0.5:6380 --level=2`,
            '',
            'PROGRAMMATIC USE (no CLI):',
            "  import SyDBApiTest from './test_sydb_api.js';",
            '  const report = await SyDBApiTest.run({ level: 2, log: true, silent: true });',
            '  const all = await SyDBApiTest.runAll();',
            '',
            'EXIT CODE: 0 when there are no critical failures and at least 70% of executed steps passed, otherwise 1.'
        ].join('\n');
    }

    static printHelp(programName) {
        console.log(SyDBApiTest.help(programName));
    }

    static parseArgs(argv = []) {
        const options = {};
        const errors = [];

        for (let i = 0; i < argv.length; i++) {
            const arg = argv[i];
            const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
            const key = eq > -1 ? arg.slice(0, eq) : arg;
            const inline = eq > -1 ? arg.slice(eq + 1) : undefined;
            const takeValue = () => {
                if (inline !== undefined) return inline;
                if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) return argv[++i];
                return undefined;
            };

            switch (key) {
                case '--level':
                case '-l': {
                    const value = parseInt(takeValue(), 10);
                    if (![1, 2, 3].includes(value)) errors.push(`Invalid level for ${key} (use 1, 2 or 3)`);
                    else options.level = value;
                    break;
                }
                case '--all':
                case '-a':
                    options.all = true;
                    break;
                case '--log': {
                    if (inline !== undefined) options.log = inline || true;
                    else if (i + 1 < argv.length && argv[i + 1].endsWith('.json')) options.log = argv[++i];
                    else options.log = true;
                    break;
                }
                case '--verbose':
                case '-v':
                    options.verbose = true;
                    break;
                case '--no-color':
                    options.color = false;
                    break;
                case '--output':
                case '-o':
                    options.output = inline !== undefined && inline !== '' ? inline : true;
                    break;
                case '--dual': {
                    options.dual = true;
                    options.reqs = true;
                    if (inline !== undefined && inline !== '') {
                        const value = Number(inline);
                        if (!Number.isFinite(value) || value <= 0) errors.push('Invalid --dual duration (use --dual or --dual=MINUTES with MINUTES > 0)');
                        else options.long = value;
                    }
                    break;
                }
                case '--reqs': {
                    options.reqs = true;
                    if (inline !== undefined && inline !== '') {
                        const value = Number(inline);
                        if (!Number.isFinite(value) || value <= 0) errors.push('Invalid --reqs duration (use --reqs or --reqs=SECONDS with SECONDS > 0)');
                        else options.reqsDuration = value;
                    }
                    break;
                }
                case '--reqs-duration': {
                    const value = Number(takeValue());
                    if (!Number.isFinite(value) || value <= 0) errors.push('Invalid --reqs-duration (seconds > 0)');
                    else options.reqsDuration = value;
                    break;
                }
                case '--reqs-workers': {
                    const value = parseInt(takeValue(), 10);
                    if (!Number.isInteger(value) || value <= 0 || value > 10000) errors.push('Invalid --reqs-workers (use 1-10000)');
                    else options.reqsWorkers = value;
                    break;
                }
                case '--reqsteps':
                case '--reqs-steps': {
                    const value = takeValue();
                    if (!value || !/^[1-4]+$/.test(value)) {
                        errors.push('Invalid --reqsteps (use digits 1-4, e.g. --reqsteps=24 runs steps 2 and 4)');
                    } else {
                        options.reqs = true;
                        options.reqsSteps = [...new Set(value.split('').map(Number))].sort((a, b) => a - b);
                    }
                    break;
                }
                case '--long': {
                    if (inline !== undefined && inline !== '') {
                        const value = Number(inline);
                        if (!Number.isFinite(value) || value <= 0) errors.push('Invalid --long duration (use --long or --long=MINUTES with MINUTES > 0)');
                        else options.long = value;
                    } else {
                        options.long = true;
                    }
                    break;
                }
                case '--view': {
                    if (inline !== undefined && inline !== '') {
                        if (!RESULT_TYPES.includes(inline)) errors.push(`Invalid --view type (use ${RESULT_TYPES.join(', ')})`);
                        else options.view = inline;
                    } else {
                        options.view = true;
                    }
                    break;
                }
                case '--redis':
                    options.redis = true;
                    if (inline !== undefined && inline !== '') options.redisUrl = inline;
                    break;
                case '--redis-url': {
                    const value = takeValue();
                    if (!value) errors.push('--redis-url requires a value');
                    else {
                        options.redis = true;
                        options.redisUrl = value;
                    }
                    break;
                }
                case '--redis-host': {
                    const value = takeValue();
                    if (!value) errors.push('--redis-host requires a value');
                    else {
                        options.redis = true;
                        options.redisHost = value;
                    }
                    break;
                }
                case '--redis-port': {
                    const value = parseInt(takeValue(), 10);
                    if (!Number.isInteger(value) || value <= 0 || value > 65535) errors.push('Invalid --redis-port');
                    else {
                        options.redis = true;
                        options.redisPort = value;
                    }
                    break;
                }
                case '--redis-password': {
                    const value = takeValue();
                    if (!value) errors.push('--redis-password requires a value');
                    else {
                        options.redis = true;
                        options.redisPassword = value;
                    }
                    break;
                }
                case '--redis-bin': {
                    const value = takeValue();
                    if (!value) errors.push('--redis-bin requires a value');
                    else options.redisBin = value;
                    break;
                }
                case '--keep':
                    options.keep = true;
                    break;
                case '--managed':
                    options.managed = true;
                    break;
                case '--url': {
                    const value = takeValue();
                    if (!value) errors.push('--url requires a value');
                    else options.url = value;
                    break;
                }
                case '--port': {
                    const value = parseInt(takeValue(), 10);
                    if (!Number.isInteger(value) || value <= 0 || value > 65535) errors.push('Invalid --port');
                    else options.port = value;
                    break;
                }
                case '--base-dir': {
                    const value = takeValue();
                    if (!value) errors.push('--base-dir requires a value');
                    else options.baseDir = value;
                    break;
                }
                case '--sydb': {
                    const value = takeValue();
                    if (!value) errors.push('--sydb requires a value');
                    else options.sydbPath = value;
                    break;
                }
                case '--long-duration': {
                    const value = Number(takeValue());
                    if (!Number.isFinite(value) || value < 0) errors.push('Invalid --long-duration');
                    else options.longDuration = value;
                    break;
                }
                case '--timeout': {
                    const value = Number(takeValue());
                    if (!Number.isFinite(value) || value <= 0) errors.push('Invalid --timeout');
                    else options.timeoutMs = value;
                    break;
                }
                case '--help':
                case '-h':
                    options.help = true;
                    break;
                default:
                    errors.push(`Unknown option: ${arg}`);
            }
        }

        return { options, errors };
    }

    // CLI entry point. Returns the process exit code.
    static async main(argv = process.argv.slice(2)) {
        const { options, errors } = SyDBApiTest.parseArgs(argv);

        if (options.help) {
            SyDBApiTest.printHelp();
            return 0;
        }
        if (errors.length > 0) {
            for (const error of errors) console.error(error);
            console.error('');
            SyDBApiTest.printHelp();
            return 1;
        }

        if (options.view !== undefined) {
            const viewType = typeof options.view === 'string' ? options.view : null;
            const viewColor = options.color === undefined ? Boolean(process.stdout.isTTY) : Boolean(options.color);
            if (process.stdin.isTTY && process.stdout.isTTY) {
                await viewGlobalResultsInteractive(viewType, viewColor);
            } else {
                viewGlobalResults(viewType, viewColor);
            }
            return 0;
        }

        const report = await SyDBApiTest.run(options);
        return report.summary.exitCode;
    }
}

export default SyDBApiTest;
export { SyDBApiTest };

const invokedDirectly = (() => {
    try {
        return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(THIS_FILE);
    } catch (error) {
        return false;
    }
})();

if (invokedDirectly) {
    SyDBApiTest.main(process.argv.slice(2)).then((code) => {
        process.exit(code);
    }).catch((error) => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}
