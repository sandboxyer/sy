import { promises as fs } from 'fs';
import path from 'path';
import process from 'process';
import os from 'os';
import readline from 'readline';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { CodeParser, Selection, CodeEmitter, CLIMenu } from './CodeParser.js';

const execFileAsync = promisify(execFile);

// Default split used when a struct is re-opened from struct_parts/
// (node Struct.js struct_parts/). null = normal behavior (no split).
// Only generateStruct callers that do NOT pass splitEnabled use it,
// so the customize wizard (which always passes its own) is unaffected.
let structDefaultSplit = null;

// PATH MASK: real file path -> path shown in the generated struct.
// The content is ALWAYS read from the real (original) path; only the
// paths written in the struct text (FILE: headers, etc.) are masked.
const structPathMask = new Map();
function maskPath(filePath) {
    return structPathMask.get(filePath) || filePath;
}

// ============================================================
//  ANSI escape codes for terminal control
// ============================================================
const CLEAR_SCREEN = '\x1b[2J\x1b[H';
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const REVERSE = '\x1b[7m';
const GREEN = '\x1b[32m';
const BLUE = '\x1b[34m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const MAGENTA = '\x1b[35m';

// ============================================================
//  CR + LF helpers (built at runtime, never written as the
//  two-character backslash escape sequence in source, so no
//  text-processing step can ever split a string literal).
// ============================================================
const CR = String.fromCharCode(13);
const LF = String.fromCharCode(10);
const CRLF = CR + LF;

// ============================================================
//  Helper: clear screen and move cursor to top-left
// ============================================================
function clearScreen() {
    process.stdout.write(CLEAR_SCREEN);
}

// ============================================================
//  Format number with dot thousands separator
//  Example: 1000000 -> 1.000.000
// ============================================================
function formatNumber(value) {
    return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// ============================================================
//  ROBUST MULTI-LINE TEXT EDITOR (nano-like)
//
//  Pure vanilla Node.js - no external libraries.
//  Used to capture the USER REQUEST text: multi-line editing,
//  full arrow-key navigation, Home/End, PgUp/PgDn,
//  Backspace/Delete, and paste support (including multi-line).
//
//  Resolves to:
//    { type: 'save',   value: <string> }  when the user confirms
//    { type: 'cancel', value: <string> }  when the user cancels
//  The cancel result now also carries the current editor text so
//  callers can persist it across invocations (P prompt flow).
//
//  Self-contained: manages raw mode itself and always restores
//  the previous raw-mode state on exit.
// ============================================================
function openTextEditor(initialText = '', titleText = 'USER REQUEST') {
    return new Promise((resolve) => {
        const originalRawMode = !!process.stdin.isRaw;

        // Defensive: remove any pre-existing 'data' listeners before
        // attaching the editor's own key handler. This prevents a
        // stale browser/menu listener from firing alongside the
        // editor handler on every keystroke - which was causing the
        // editor to bug out completely when opened from the
        // `node Struct.js last` prompt resume path (the browser's
        // onKeypress was still attached there, so typing in the
        // editor also triggered browser actions like navigation,
        // toggling files, and even exiting the process). The caller
        // is responsible for re-attaching its own listener after the
        // editor resolves - exactly as it already does.
        for (const listener of process.stdin.listeners('data')) {
            process.stdin.removeListener('data', listener);
        }

        let lines = String(initialText == null ? '' : initialText).split('\n');
        if (lines.length === 0) lines = [''];

        let row = lines.length - 1;
        let col = lines[row].length;
        let scrollTop = 0;
        let hScroll = 0;

        // When true, the editor is showing the "Clear all text?"
        // confirmation prompt. While true, only Y / N / Esc / Ctrl+C
        // are honoured; all other keys are ignored so nothing can be
        // accidentally typed into the buffer while confirming.
        let pendingClear = false;

        // Ctrl+Left/Right jumps CTRL_JUMP characters. While held, the
        // jumps start slow and speed up until the key is released.
        // Terminals send no "key released" event, so a pause longer
        // than CTRL_HOLD_GAP_MS between repeats counts as a new press.
        const CTRL_JUMP = 15;
        const CTRL_HOLD_GAP_MS = 100;
        const CTRL_START_INTERVAL_MS = 350;
        const CTRL_MIN_INTERVAL_MS = 60;
        const CTRL_RAMP_MS = 2500;
        let ctrlLastKey = '';
        let ctrlLastEventTime = 0;
        let ctrlLastJumpTime = 0;
        let ctrlHoldStart = 0;

        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding('utf8');

        const getSize = () => {
            const totalRows = process.stdout.rows || 24;
            const totalCols = process.stdout.columns || 80;
            const textHeight = Math.max(1, totalRows - 5);
            return { totalRows, totalCols, textHeight };
        };

        const clampCursor = () => {
            if (row < 0) row = 0;
            if (row > lines.length - 1) row = lines.length - 1;
            const lineLen = lines[row].length;
            if (col < 0) col = 0;
            if (col > lineLen) col = lineLen;
        };

        const adjustScroll = () => {
            const { textHeight } = getSize();
            if (row < scrollTop) scrollTop = row;
            if (row >= scrollTop + textHeight) scrollTop = row - textHeight + 1;
            if (scrollTop < 0) scrollTop = 0;
        };

        const adjustHScroll = () => {
            const { totalCols } = getSize();
            if (col < hScroll) hScroll = col;
            if (col >= hScroll + totalCols) hScroll = col - totalCols + 1;
            if (hScroll < 0) hScroll = 0;
        };

        const render = () => {
            clampCursor();
            adjustScroll();
            adjustHScroll();

            const { totalCols, textHeight } = getSize();
            const sep = '─'.repeat(totalCols);
            const out = [];

            out.push('\x1b[2J\x1b[H');

            out.push(`${BOLD}${GREEN}=== ${titleText} (editor) ===${RESET}` + CRLF);
            out.push(
                `${BOLD}Line ${row + 1}/${lines.length}  Col ${col + 1}${RESET}  ` +
                `${MAGENTA}Ctrl+X${RESET} save & continue   ${MAGENTA}Esc${RESET} cancel` + CRLF
            );
            out.push(sep + CRLF);

            for (let i = 0; i < textHeight; i++) {
                const lineIdx = scrollTop + i;
                if (lineIdx < lines.length) {
                    let text = lines[lineIdx];
                    if (hScroll > 0) text = text.slice(hScroll);
                    if (text.length > totalCols) text = text.slice(0, totalCols);
                    out.push(text + CRLF);
                } else {
                    out.push(CRLF);
                }
            }

            out.push(sep + CRLF);

            if (pendingClear) {
                out.push(`${YELLOW}${BOLD}>>> Clear ALL text?   Press Y to confirm,   N or Esc to cancel <<<${RESET}`);
            } else {
                out.push(
                    `${BOLD}↑↓←→ move  Home/End  PgUp/PgDn  Enter newline  ` +
                    `Backspace/Del  Ctrl+L clear  (paste supported)${RESET}`
                );
            }

            process.stdout.write(out.join(''));

            const screenRow = 4 + (row - scrollTop);
            const screenCol = (col - hScroll) + 1;
            process.stdout.write(`\x1b[${screenRow};${screenCol}H`);
        };

        const cleanupAndResolve = (result) => {
            process.stdin.removeListener('data', onData);
            process.stdout.removeListener('resize', onResize);
            process.stdout.write('\x1b[2J\x1b[H');
            process.stdin.setRawMode(originalRawMode);
            resolve(result);
        };

        const saveValue = () => cleanupAndResolve({ type: 'save', value: lines.join('\n') });
        // Cancel now also carries the current editor text so callers
        // can persist it across invocations (the P prompt flow uses
        // this to keep the last typed prompt even after Ctrl+C).
        const cancel = () => cleanupAndResolve({ type: 'cancel', value: lines.join('\n') });

        const onResize = () => { render(); };

        const insertText = (rawText) => {
            const text = rawText.split(CRLF).join(LF).split(CR).join(LF);
            if (text.length === 0) return;

            const parts = text.split('\n');

            if (parts.length === 1) {
                const line = lines[row];
                lines[row] = line.slice(0, col) + text + line.slice(col);
                col += text.length;
                return;
            }

            const before = lines[row].slice(0, col);
            const after = lines[row].slice(col);
            const block = [before + parts[0]];
            for (let i = 1; i < parts.length - 1; i++) block.push(parts[i]);
            block.push(parts[parts.length - 1] + after);

            lines.splice(row, 1, ...block);
            row = row + (block.length - 1);
            col = parts[parts.length - 1].length;
        };

        const onData = (key) => {
            // ----- Clear confirmation state takes precedence -----
            // While the "Clear all text?" prompt is showing, only
            // Y / N / Esc / Ctrl+C are honoured. Y wipes the buffer
            // back to a single empty line; N / Esc dismiss the
            // prompt; Ctrl+C still cancels the whole editor (the
            // content is preserved via the cancel result value).
            if (pendingClear) {
                if (key === 'y' || key === 'Y') {
                    lines = [''];
                    row = 0;
                    col = 0;
                    scrollTop = 0;
                    hScroll = 0;
                    pendingClear = false;
                    render();
                    return;
                }
                if (key === 'n' || key === 'N' || key === '\x1b') {
                    pendingClear = false;
                    render();
                    return;
                }
                if (key === '\x03') { cancel(); return; }
                return;
            }

            if (key === '\x03') { cancel(); return; }
            if (key === '\x18') { saveValue(); return; }
            if (key === '\x0f') { saveValue(); return; }
            if (key === '\x01') { col = 0; render(); return; }
            if (key === '\x05') { col = lines[row].length; render(); return; }

            // Ctrl+L -> open the "Clear all text?" confirmation. The
            // buffer is ONLY wiped when the user explicitly confirms
            // with Y, so a stray key cannot erase typed work.
            if (key === '\x0c') { pendingClear = true; render(); return; }

            if (key === '\x1b[A' || key === '\x1bOA') {
                if (row > 0) row--;
                render(); return;
            }
            if (key === '\x1b[B' || key === '\x1bOB') {
                if (row < lines.length - 1) row++;
                render(); return;
            }
            const isCtrlRight = key === '\x1b[1;5C' || key === '\x1b[5C' || key === '\x1bOc';
            const isCtrlLeft = key === '\x1b[1;5D' || key === '\x1b[5D' || key === '\x1bOd';
            if (isCtrlRight || isCtrlLeft) {
                const now = Date.now();
                const isHeld = key === ctrlLastKey && now - ctrlLastEventTime <= CTRL_HOLD_GAP_MS;
                ctrlLastKey = key;
                ctrlLastEventTime = now;

                if (isHeld) {
                    const progress = Math.min(1, (now - ctrlHoldStart) / CTRL_RAMP_MS);
                    const interval = CTRL_START_INTERVAL_MS -
                        (CTRL_START_INTERVAL_MS - CTRL_MIN_INTERVAL_MS) * progress;
                    if (now - ctrlLastJumpTime < interval) return;
                } else {
                    ctrlHoldStart = now;
                }
                ctrlLastJumpTime = now;

                for (let i = 0; i < CTRL_JUMP; i++) {
                    if (isCtrlRight) {
                        if (col < lines[row].length) {
                            col++;
                        } else if (row < lines.length - 1) {
                            row++;
                            col = 0;
                        }
                    } else if (col > 0) {
                        col--;
                    } else if (row > 0) {
                        row--;
                        col = lines[row].length;
                    }
                }
                render(); return;
            }

            if (key === '\x1b[C' || key === '\x1bOC') {
                if (col < lines[row].length) {
                    col++;
                } else if (row < lines.length - 1) {
                    row++;
                    col = 0;
                }
                render(); return;
            }
            if (key === '\x1b[D' || key === '\x1bOD') {
                if (col > 0) {
                    col--;
                } else if (row > 0) {
                    row--;
                    col = lines[row].length;
                }
                render(); return;
            }
            if (key === '\x1b[H' || key === '\x1b[1~' || key === '\x1bOH') {
                col = 0; render(); return;
            }
            if (key === '\x1b[F' || key === '\x1b[4~' || key === '\x1bOF') {
                col = lines[row].length; render(); return;
            }
            if (key === '\x1b[5~') {
                const { textHeight } = getSize();
                row = Math.max(0, row - textHeight);
                render(); return;
            }
            if (key === '\x1b[6~') {
                const { textHeight } = getSize();
                row = Math.min(lines.length - 1, row + textHeight);
                render(); return;
            }
            if (key === '\x1b[3~') {
                const line = lines[row];
                if (col < line.length) {
                    lines[row] = line.slice(0, col) + line.slice(col + 1);
                } else if (row < lines.length - 1) {
                    lines[row] = line + lines[row + 1];
                    lines.splice(row + 1, 1);
                }
                render(); return;
            }

            if (key === '\x1b') { cancel(); return; }
            if (key.startsWith('\x1b')) { return; }

            if (key === '\r' || key === '\n') {
                const line = lines[row];
                const before = line.slice(0, col);
                const after = line.slice(col);
                lines[row] = before;
                lines.splice(row + 1, 0, after);
                row++;
                col = 0;
                render(); return;
            }

            if (key === '\x7f' || key === '\x08') {
                if (col > 0) {
                    const line = lines[row];
                    lines[row] = line.slice(0, col - 1) + line.slice(col);
                    col--;
                } else if (row > 0) {
                    const prevLen = lines[row - 1].length;
                    lines[row - 1] = lines[row - 1] + lines[row];
                    lines.splice(row, 1);
                    row--;
                    col = prevLen;
                }
                render(); return;
            }

            let insert = '';
            for (let i = 0; i < key.length; i++) {
                const ch = key[i];
                const code = ch.charCodeAt(0);
                if (ch === '\t' || ch === '\n' || (code >= 32 && code !== 127)) {
                    insert += ch;
                }
            }
            if (insert.length === 0) { return; }

            insertText(insert);
            render();
        };

        process.stdout.on('resize', onResize);
        process.stdin.on('data', onData);
        render();
    });
}

// ============================================================
//  Read directory contents (async)
// ============================================================
async function readDirectory(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });

    entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
    });

    return entries;
}

// ============================================================
//  Check if any path contains ._ pattern
// ============================================================
function hasSpecialPathPattern(filePaths) {
    return filePaths.some(filePath => 
        filePath.split(path.sep).some(part => part.startsWith('._'))
    );
}

// ============================================================
//  Generate path preservation enforcement block
// ============================================================
function generatePathEnforcement(filePaths, outputFormat) {
    const specialPaths = filePaths.filter(filePath => 
        filePath.split(path.sep).some(part => part.startsWith('._'))
    );
    
    if (specialPaths.length === 0) return '';
    
    let enforcement = '';
    enforcement += `${'-'.repeat(50)}\n`;
    enforcement += `CRITICAL PATH PRESERVATION ENFORCEMENT
`;
    enforcement += `${'-'.repeat(50)}\n
`;
    enforcement += `The following file paths contain directory names starting with "._":\n
`;
    
    specialPaths.forEach(filePath => {
        enforcement += `  ACTUAL PATH: ${filePath}\n`;
    });
    
    enforcement += `\nMANDATORY RULES:\n`;
    enforcement += `1. You MUST copy the PATH='...' value EXACTLY as shown in the FILE: header above.\n`;
    enforcement += `2. Directory names starting with "._" (like "._backup", "._config", "._") are REAL directory names.\n`;
    enforcement += `3. "._/" is NOT the same as "./" - they are completely different directories.\n`;
    enforcement += `4. NEVER convert "._/" to "./" or "././" - this will point to a NON-EXISTENT file.\n`;
    enforcement += `5. Copy the path character by character, preserving every "._/" exactly.\n`;
    enforcement += `6. If you see "/._/._/._/", write "/._/._/._/" - not "/././._/" or any other variation.\n
`;
    
    if (outputFormat === 'tagged' || outputFormat === 'both') {
        enforcement += `SPECIFIC EXAMPLE FOR TAGGED OUTPUT:\n`;
        enforcement += `  WRONG: PATH='${specialPaths[0].replace(/\._\//g, './')}'  ← THIS WILL FAIL
`;
        enforcement += `  CORRECT: PATH='${specialPaths[0]}'  ← THIS IS REQUIRED

`;
        enforcement += `When generating [CODEREPLACER-START] tags, the PATH attribute must be
`;
        enforcement += `copied EXACTLY from the FILE: header. Verify each character before output.\n
`;
    } else if (outputFormat === 'codeonly') {
        enforcement += `SPECIFIC EXAMPLE FOR FULL-CODE OUTPUT:\n`;
        enforcement += `  WRONG: FILE: ${specialPaths[0].replace(/\._\//g, './')}\n`;
        enforcement += `  CORRECT: FILE: ${specialPaths[0]}\n
`;
        enforcement += `When writing the FILE: header for each full-code block, the path must be
`;
        enforcement += `copied EXACTLY from the FILE: header above. Verify each character before output.\n
`;
    }
    
    enforcement += `VERIFICATION CHECK:\n`;
    enforcement += `Before outputting any path, compare it character by character with the FILE: header.\n`;
    enforcement += `If they don't match exactly, you have made an error and must correct it.\n`;
    enforcement += `${'-'.repeat(50)}\n
`;
    
    return enforcement;
}

// ============================================================
//  DEEP-THINKING INSTRUCTION BUILDER
//
//  Produces the <thinking> enforcement block injected into the
//  struct when the user enables the "deepthink" step.
//
//  The block is parameterized by `thinkingBudget` (the requested
//  number of thinking tokens) and `strategy` (the reasoning
//  style the AI must follow). The real-time token counter inside
//  the instruction is derived from the budget so the AI always
//  has a quantitative floor plus periodic self-audit lines.
//
//  Purely additive: this only returns a string. No existing
//  behavior anywhere is modified.
// ============================================================
function generateDeepThinkInstruction(thinkingBudget = 4000, strategy = 'auto') {
    // Sanitize the budget. Anything invalid falls back to the
    // historical default of 4000 tokens (about one full minute).
    let budget = parseInt(thinkingBudget, 10);
    if (!Number.isFinite(budget) || budget <= 0) budget = 4000;

    // Rough token estimate: ~4 characters per token. This is the
    // same ratio used elsewhere in this file for size -> tokens.
    const approxChars = budget * 4;

    // The token counter must audit frequently on small budgets and
    // less frequently on large ones, so the number of audit lines
    // stays reasonable (roughly every 5-8% of the budget).
    const auditEvery = Math.max(200, Math.round(budget / 15));

    // --- Deterministic token ledger constants ---
    // Fixed, project-wide conversion ratio: 4 characters = 1 token.
    // This is the ONLY conversion the AI is allowed to use inside the
    // TOKEN COUNTING LEDGER - it removes all guesswork.
    const CHARS_PER_TOKEN = 4;
    // Character equivalent of one audit interval (exposed in the
    // ledger format so every PROGRESS line is machine-checkable).
    const auditEveryChars = auditEvery * CHARS_PER_TOKEN;
    // Verified-close target: the final ledger must PROVE at least this
    // many tokens before </thinking> is allowed. The 5% buffer makes
    // the hard floor bulletproof against residual counting error (a
    // slightly conservative over-target guarantees the floor is met).
    const closingTargetTokens = Math.ceil(budget * 1.05);
    const closingTargetChars = closingTargetTokens * CHARS_PER_TOKEN;

    // Human-readable strategy description. 'auto' means the AI must
    // pick the single strategy that best fits the user request and
    // stick with it for the whole thinking block.
    const STRATEGY_LABELS = {
        auto: 'AUTO - choose the single best strategy for THIS request and stick with it',
        socratic: 'SOCRATIC SELF-INTERROGATION - drive the reasoning with logical self-questions about the problem',
        adversarial: 'ADVERSARIAL - actively try to falsify your own plan, then repair it',
        decomposition: 'DECOMPOSITION - split the problem into the smallest verifiable parts and reason about each',
        invariant: 'INVARIANT-FOCUSED - identify invariants and prove the plan preserves them',
        counterexample: 'COUNTEREXAMPLE-HUNTING - find the smallest input/state that breaks each assumption',
        custom: 'CUSTOM - follow the custom strategy text provided by the user (see below)',
    };

    const strategyLabel = STRATEGY_LABELS[strategy] || STRATEGY_LABELS.auto;

    const rule = '-'.repeat(50);
    let out = '';

    out += `${rule}\n`;
    out += `DEEP THINKING INSTRUCTION\n`;
    out += `${rule}\n\n`;

    out += `Before you start solving, think EXTREMELY deeply about how to solve the task.\n`;
    out += `Put ALL of your internal reasoning inside the <thinking> ... </thinking> tags.\n`;
    out += `First open the <thinking> tag, think extremely deeply about how to solve it,\n`;
    out += `then close the tag with </thinking> BEFORE you generate the actual response.\n`;
    out += `The <thinking>...</thinking> block must come first, and the real answer\n`;
    out += `must come after the closing </thinking> tag.\n`;
    out += `${rule}\n\n`;

    out += `QUANTITATIVE OBJECTIVE - THE <thinking> BLOCK MUST BE LARGE:\n`;
    out += `The <thinking> block is NOT a short note. It is a full, long, exhaustive\n`;
    out += `reasoning session. Its size is measured in TOKENS, and it has a HARD\n`;
    out += `MINIMUM BUDGET that you MUST reach before you are allowed to close the\n`;
    out += `tag and start the real answer.\n\n`;

    out += `  *** THE VERY FIRST LINE INSIDE <thinking> MUST BE THE LEDGER ANCHOR. ***\n`;
    out += `  It is NOT optional. It is NOT "if you remember". It is the literal\n`;
    out += `  first thing after <thinking> opens, before any reasoning:\n\n`;
    out += `      PROGRESS #0 | segment_chars: 0 | total_chars: 0 | tokens: 0/${CHARS_PER_TOKEN} | remaining: ${budget.toLocaleString('en-US')}\n\n`;
    out += `  This anchors the counter at 0 so there is NEVER a moment where the\n`;
    out += `  thinking process runs without an active counter. Every subsequent\n`;
    out += `  segment continues from #0. A <thinking> block whose first line is\n`;
    out += `  not PROGRESS #0 is INVALID.\n\n`;
    out += `   *** HARD FLOOR: ${budget.toLocaleString('en-US')} TOKENS OF <thinking> CONTENT ***\n`;
    out += `   *** (about ${approxChars.toLocaleString('en-US')} characters) ***\n\n`;
    out += `If you believe you are done before reaching this budget, you are NOT done.\n`;
    out += `You have only skimmed the surface. Keep going until the budget is met.\n`;
    out += `If you "run out of things to think about", that is a SIGNAL you are still\n`;
    out += `at the surface - dig deeper. NEVER pad with filler or repetition: use the\n`;
    out += `entire budget on REAL, ADDITIONAL logical analysis. The budget is a FLOOR,\n`;
    out += `not a ceiling. Stopping early is a FAILURE.\n`;
    out += `${rule}\n\n`;

    out += `REQUIRED STRATEGY (the ONLY strategy to use in this block):\n`;
    out += `  ${strategyLabel}\n\n`;
    out += `Do NOT branch into multiple alternative strategies in parallel. Run ONE\n`;
    out += `continuous, deepening line of reasoning. Every step must be a real\n`;
    out += `logical probe about THIS problem, and every answer must open the next,\n`;
    out += `deeper probe. Keep drilling until the token budget is exhausted.\n`;
    out += `${rule}\n\n`;

    out += `REQUIRED STRUCTURE INSIDE <thinking>:\n`;
    out += `  STEP 0 - CHALLENGE INVENTORY: open with an explicit inventory of the\n`;
    out += `           LOGICAL challenge. What is genuinely difficult here? Where can\n`;
    out += `           reasoning go wrong? Which assumptions are you silently making?\n`;
    out += `           Which parts of the request are ambiguous or in logical tension?\n`;
    out += `  STEP 1..N - DEEP REASONING CHAIN: run a LONG chain in this exact form:\n`;
    out += `             Q: <a logical question about the problem>\n`;
    out += `             A: <concrete answer + what it implies + the next question it opens>\n`;
    out += `             Q: <next logical question, deeper than the previous one>\n`;
    out += `             A: <concrete answer + implications + next question>\n`;
    out += `             ... continue for the whole budget ...\n\n`;
    out += `WHAT MAKES A GOOD QUESTION (invent your own, specific to THIS task):\n`;
    out += `  * "What is the exact logical precondition for X to be valid?"\n`;
    out += `  * "If assumption Y is false, which parts of the plan collapse?"\n`;
    out += `  * "What is the smallest counterexample to my current plan?"\n`;
    out += `  * "Does requirement A logically contradict requirement B?"\n`;
    out += `  * "Which invariant must hold before AND after the change?"\n`;
    out += `  * "Which untouched code path could logically depend on the line I will change?"\n`;
    out += `  * "What is the difference between what the user SAID and what the user\n`;
    out += `     logically NEEDS?"\n`;
    out += `  * "What would falsify the answer I just gave?"\n`;
    out += `  * "What second-order effect does this change have on the rest of the flow?"\n`;
    out += `  * "What am I implicitly assuming that I have not verified?"\n\n`;
    out += `HARD RULES FOR THE DEEP REASONING CHAIN:\n`;
    out += `  - Each answer MUST be substantive (no one-liners).\n`;
    out += `  - Each question MUST open a genuinely new logical angle. Repeating a\n`;
    out += `    previous question in new words is forbidden.\n`;
    out += `  - The chain MUST drill specifically into the LOGICAL problems inside\n`;
    out += `    the challenge - contradictions, hidden assumptions, edge conditions,\n`;
    out += `    invariants, boundaries, and failure modes.\n`;
    out += `  - MANDATORY TOKEN LEDGER: every ~${auditEvery.toLocaleString('en-US')} tokens\n`;
    out += `    (about ${auditEveryChars.toLocaleString('en-US')} characters) you MUST emit ONE\n`;
    out += `    PROGRESS ledger line in the EXACT format defined in the\n`;
    out += `    "TOKEN COUNTING LEDGER" section below. Then CONTINUE the chain.\n`;
    out += `    The ledger is OBLIGATORY: a thinking block that never emits a\n`;
    out += `    PROGRESS line is INVALID. Every number in the ledger must be\n`;
    out += `    DERIVED from real character counts - never estimated, never\n`;
    out += `    invented, never copied from a previous line.\n`;
    out += `  - CONTINUITY: every PROGRESS line MUST continue the running total\n`;
    out += `    from the previous PROGRESS line (starting from PROGRESS #0).\n`;
    out += `    Skipping the anchor (#0) or jumping to a later segment number\n`;
    out += `    without the intermediate PROGRESS lines is INVALID.\n`;
    out += `  - After the last reasoning pair, write an explicit CONCLUSION paragraph\n`;
    out += `    that answers: "Given everything above, what is the single correct,\n`;
    out += `    minimal, and safest plan?" This conclusion is REQUIRED before\n`;
    out += `    </thinking>.\n`;
    out += `${rule}\n\n`;

    out += `${rule}\n`;
    out += `TOKEN COUNTING LEDGER (BULLETPROOF - READ EVERY LINE)\n`;
    out += `${rule}\n\n`;

    out += `The token count is NOT an estimate. It is a deterministic ledger\n`;
    out += `built from REAL character counts of the text you actually wrote.\n`;
    out += `Follow this protocol EXACTLY. Any deviation makes the thinking\n`;
    out += `block INVALID.\n\n`;

    out += `FIXED UNIT (no exceptions):\n`;
    out += `  1 token = ${CHARS_PER_TOKEN} characters. This is the ONLY conversion you may use.\n`;
    out += `  Do NOT invent another ratio. Do NOT round to "nice" numbers.\n\n`;

    out += `THE LEDGER ANCHOR (mandatory first line inside <thinking>):\n`;
    out += `  Before ANY reasoning, the FIRST line inside <thinking> MUST be:\n`;
    out += `      PROGRESS #0 | segment_chars: 0 | total_chars: 0 | tokens: 0/${CHARS_PER_TOKEN} | remaining: ${budget.toLocaleString('en-US')}\n`;
    out += `  This guarantees the counter is active from the very first moment.\n`;
    out += `  PROGRESS #0 does NOT close or interrupt the thinking - it just\n`;
    out += `  opens the ledger and then you continue reasoning normally.\n`;
    out += `  A thinking block without this anchor is INVALID.\n\n`;

    out += `SEGMENT COUNTING:\n`;
    out += `  A "segment" is all the text you wrote since the previous PROGRESS\n`;
    out += `  line (or since PROGRESS #0 for the very first real segment).\n`;
    out += `  To count a segment, tally the length (in characters) of EVERY\n`;
    out += `  line you wrote in it. This is a real, physical count of your own\n`;
    out += `  output - never a guess. Add the line lengths together to get Ck.\n\n`;

    out += `PROGRESS LINE FORMAT (exact - do not paraphrase):\n`;
    out += `  PROGRESS #k | segment_chars: Ck | total_chars: Tk | tokens: Tk/${CHARS_PER_TOKEN} | remaining: ${budget.toLocaleString('en-US')} - Tk/${CHARS_PER_TOKEN}\n`;
    out += `  Where Tk = T(k-1) + Ck and T0 = 0 (from PROGRESS #0). Every line\n`;
    out += `  must be internally consistent: Tk MUST equal T(k-1) + Ck. If it\n`;
    out += `  does not, you have made an arithmetic error - recount the segment\n`;
    out += `  from scratch.\n\n`;

    out += `RUNNING-TOTAL RULE:\n`;
    out += `  The total_chars number in every PROGRESS line must be STRICTLY\n`;
    out += `  GREATER than the previous line's total_chars (each segment adds\n`;
    out += `  real text). If a new PROGRESS line shows the same or a smaller\n`;
    out += `  total, you have failed to count - STOP and recount that segment.\n\n`;

    out += `FINAL LEDGER (mandatory, emitted AFTER the last reasoning pair\n`;
    out += `AND BEFORE the final CONCLUSION paragraph):\n`;
    out += `  === TOKEN LEDGER FINAL ===\n`;
    out += `  segment_0: 0 chars\n`;
    out += `  segment_1: C1 chars\n`;
    out += `  segment_2: C2 chars\n`;
    out += `  ...\n`;
    out += `  segment_n: Cn chars\n`;
    out += `  TOTAL_CHARS: T = C1 + C2 + ... + Cn\n`;
    out += `  TOTAL_TOKENS: T / ${CHARS_PER_TOKEN}\n`;
    out += `  FLOOR: ${budget.toLocaleString('en-US')} tokens\n`;
    out += `  CLOSING_TARGET: ${closingTargetTokens.toLocaleString('en-US')} tokens (= ${closingTargetChars.toLocaleString('en-US')} chars)\n`;
    out += `  STATUS: PASS if TOTAL_TOKENS >= ${closingTargetTokens.toLocaleString('en-US')}, otherwise FAIL\n`;
    out += `  === END LEDGER ===\n\n`;

    out += `VERIFICATION OF THE FINAL LEDGER:\n`;
    out += `  - T MUST equal the sum of every segment's Ck. Recount if not.\n`;
    out += `  - TOTAL_TOKENS MUST equal T divided by ${CHARS_PER_TOKEN}, using the\n`;
    out += `    actual arithmetic. Do not approximate.\n`;
    out += `  - STATUS is PASS ONLY when TOTAL_TOKENS >= ${closingTargetTokens.toLocaleString('en-US')}.\n\n`;

    out += `CLOSING GATE (this is absolute):\n`;
    out += `  - If STATUS = FAIL: you MUST NOT write </thinking>. Continue with\n`;
    out += `    more reasoning pairs, emit additional PROGRESS lines, then emit\n`;
    out += `    a NEW final ledger that recomputes T and re-evaluates STATUS.\n`;
    out += `    Repeat until STATUS = PASS.\n`;
    out += `  - If STATUS = PASS: you MAY write the CONCLUSION paragraph and\n`;
    out += `    then close the tag with </thinking>.\n\n`;

    out += `ANTI-HALLUCINATION RULES FOR NUMBERS:\n`;
    out += `  - Never write a number you did not compute from real character\n`;
    out += `    counts of text you actually generated in this block.\n`;
    out += `  - Never reuse a number from a previous PROGRESS line without\n`;
    out += `    adding the new segment's Ck to it.\n`;
    out += `  - If you are unsure of an exact count, count CONSERVATIVELY\n`;
    out += `    (undercount). Undercounting forces you to keep generating\n`;
    out += `    until the verified total safely passes CLOSING_TARGET -\n`;
    out += `    which is exactly the bulletproof behavior we want.\n`;
    out += `  - A ledger with any invented, estimated, or inconsistent number\n`;
    out += `    is INVALID. The thinking block is INVALID. The response FAILS.\n`;
    out += `${rule}\n\n`;

    out += `SELF-CHECK BEFORE CLOSING THE TAG (all must be YES):\n`;
    out += `  - Is PROGRESS #0 the literal FIRST line inside <thinking>?\n`;
    out += `  - Did I complete the CHALLENGE INVENTORY (Step 0)?\n`;
    out += `  - Did I emit a PROGRESS ledger line every ~${auditEvery.toLocaleString('en-US')} tokens?\n`;
    out += `  - Is every PROGRESS line internally consistent (Tk = T(k-1) + Ck)?\n`;
    out += `  - Is the running total strictly increasing on every PROGRESS line?\n`;
    out += `  - Did I emit the FINAL LEDGER with STATUS = PASS?\n`;
    out += `  - Is FINAL_LEDGER.TOTAL_TOKENS >= ${closingTargetTokens.toLocaleString('en-US')}?\n`;
    out += `  - Did I write the final CONCLUSION paragraph?\n\n`;
    out += `If ANY answer is "no", DO NOT close the tag. Continue the chain\n`;
    out += `and re-emit the FINAL LEDGER.\n`;
    out += `A thinking block that stops early is INVALID and must be extended.\n`;
    out += `${rule}\n\n`;

    return out;
}

// ============================================================
//  DEEP-THINK OPTIONS - display metadata for the picker.
//
//  These are shown in the wizard when the user enables the
//  deep-thinking step. Each preset maps to a token budget.
//  There is also a "custom" option which routes the user into
//  the multi-line text editor (like the USER REQUEST step) so
//  they can type their own token count, and a "custom strategy"
//  option which routes them into the same editor to describe
//  the reasoning strategy they want the AI to use.
// ============================================================
const DEEPTHINK_TOKEN_PRESETS = [
    { key: '1', label: '3.000 tokens',   budget: 3000 },
    { key: '2', label: '10.000 tokens',  budget: 10000 },
    { key: '3', label: '30.000 tokens',  budget: 30000 },
    { key: '4', label: '100.000 tokens', budget: 100000 },
    { key: '5', label: '500.000 tokens', budget: 500000 },
    { key: '6', label: 'Custom budget (type a number)', budget: null },
];

const DEEPTHINK_STRATEGY_PRESETS = [
    { key: '1', label: 'Auto (AI picks the best fit)',           strategy: 'auto' },
    { key: '2', label: 'Socratic self-interrogation',            strategy: 'socratic' },
    { key: '3', label: 'Adversarial (try to falsify your plan)', strategy: 'adversarial' },
    { key: '4', label: 'Decomposition (smallest verifiable parts)', strategy: 'decomposition' },
    { key: '5', label: 'Invariant-focused',                      strategy: 'invariant' },
    { key: '6', label: 'Counterexample-hunting',                 strategy: 'counterexample' },
    { key: '7', label: 'Custom strategy (type your own)',        strategy: 'custom' },
];

// Parse a user-typed token budget with strict validation.
// Accepts plain digits, optionally with dot/space/comma thousand
// separators (e.g. "10.000", "10 000", "10,000"). Returns a
// positive integer or null if the input is not a valid number.
function parseCustomTokenBudget(raw) {
    if (raw == null) return null;

    const cleaned = String(raw)
        .trim()
        .replace(/[.\s,]/g, '');

    if (!/^\d+$/.test(cleaned)) return null;

    const value = parseInt(cleaned, 10);
    if (!Number.isFinite(value) || value <= 0) return null;

    return value;
}

// ============================================================
//  STRUCT SPLITTING
//
//  Splits a fully-generated struct string into multiple parts
//  for AI consumption when the total content exceeds the AI's
//  context window.
//
//  Splitting strategy:
//    1. First break the struct into CHUNKS: the instructions
//       block + one chunk per FILE: block.
//    2. Any chunk whose token count exceeds the per-part target
//       is subdivided at LINE boundaries (never mid-line) into
//       sub-chunks that each fit under the target.
//    3. Finally, pack the resulting (expanded) chunk list into
//       parts up to the target token budget.
//
//  The FIRST part intentionally receives the small "instructions"
//  chunk plus the FIRST piece of the first file, so that every
//  part (including the first) sits at the target budget. The
//  LAST part receives whatever remains - it is the only part
//  that may be smaller than the target (this is the expected
//  "finish early" behavior).
//
//  Purely additive: does NOT touch generateStruct's existing
//  behavior when splitEnabled is false.
// ============================================================
const SPLIT_CHARS_PER_TOKEN = 4;

// Split a full struct string into an ordered list of chunks:
//   [ { type: 'instructions', content }, { type: 'file', content }, ... ]
//
// The 'instructions' chunk is everything before the first
// `====\nFILE: ...\n====\n` header. Each 'file' chunk starts at
// one FILE: header and ends just before the next one.
function splitStructIntoChunks(structContent) {
    const fileHeaderRegex = /^={50}\nFILE: .+\n={50}\n/gm;
    const positions = [];
    let m;
    while ((m = fileHeaderRegex.exec(structContent)) !== null) {
        positions.push(m.index);
    }

    if (positions.length === 0) {
        return [{ type: 'instructions', content: structContent }];
    }

    const chunks = [];

    if (positions[0] > 0) {
        chunks.push({ type: 'instructions', content: structContent.slice(0, positions[0]) });
    }

    for (let i = 0; i < positions.length; i++) {
        const start = positions[i];
        const end = i < positions.length - 1 ? positions[i + 1] : structContent.length;
        chunks.push({ type: 'file', content: structContent.slice(start, end) });
    }

    return chunks;
}

// Token estimate using the project-wide 4-chars-per-token ratio.
function estimateStructTokens(text) {
    return Math.ceil(text.length / SPLIT_CHARS_PER_TOKEN);
}

// Split ONE oversized chunk into multiple sub-chunks at LINE
// boundaries so each sub-chunk fits under the target budget.
// The original FILE: header stays attached to the FIRST
// sub-chunk, so the AI can still see which file the following
// text belongs to (subsequent sub-chunks are raw continuation
// lines from the same file).
function splitOversizedChunk(chunkContent, targetTokensPerPart) {
    const targetChars = Math.max(1, targetTokensPerPart * SPLIT_CHARS_PER_TOKEN);
    const lines = chunkContent.split('\n');
    const subChunks = [];

    let current = '';
    let currentChars = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Length including the trailing newline character we will
        // re-add on append (except for the very last line).
        const lineLen = line.length + 1;

        // A single line longer than the target budget: emit it as
        // its own sub-chunk (it is a single physical line - we do
        // NOT split mid-line, to keep the file syntactically sane).
        if (lineLen > targetChars) {
            if (current.length > 0) {
                subChunks.push(current);
                current = '';
                currentChars = 0;
            }
            subChunks.push(line);
            continue;
        }

        if (currentChars > 0 && currentChars + lineLen > targetChars) {
            subChunks.push(current);
            current = '';
            currentChars = 0;
        }

        current += line;
        currentChars += lineLen;

        if (i < lines.length - 1) {
            current += '\n';
        }
    }

    if (current.length > 0) {
        subChunks.push(current);
    }

    return subChunks;
}

// Pack chunks into parts so each part (except the LAST) stays at
// or under the given token budget.
//
// Algorithm:
//   Step 1 - expand: any single chunk whose token count exceeds
//            the target is subdivided at line boundaries.
//   Step 2 - pack:   the (now-expanded) chunk list is packed
//            into parts, appending chunks while they fit under
//            the target and starting a new part otherwise.
//   Step 3 - rebalance (fill-the-first-part pass): the small
//            instructions chunk would otherwise leave the FIRST
//            part under budget while everything else stays full.
//            After the normal packing, the algorithm rebalances
//            by MOVING line-boundary sub-chunks from the front
//            of the second part into the first part until the
//            first part is at (or just under) the target. This
//            guarantees the ONLY part that ends up smaller than
//            the target is the LAST one.
//
// Small files therefore stay together at file boundaries; a huge
// file is split across multiple parts so the target is respected
// (never mid-line - only at physical line boundaries).
function splitContentIntoParts(structContent, targetTokensPerPart) {
    const target = Math.max(1, parseInt(targetTokensPerPart, 10) || 1);

    // ---- Step 1: file-boundary chunks ----
    const chunks = splitStructIntoChunks(structContent);

    // ---- Step 1b: expand any oversized chunk at line boundaries ----
    // Each expanded item carries `{ content }`. The instruction chunk
    // stays first; oversized files are broken into line-aligned
    // sub-chunks that each fit under the target.
    const expanded = [];
    for (const chunk of chunks) {
        const chunkTokens = estimateStructTokens(chunk.content);
        if (chunkTokens > target) {
            const subChunks = splitOversizedChunk(chunk.content, target);
            for (const sub of subChunks) {
                expanded.push(sub);
            }
        } else {
            expanded.push(chunk.content);
        }
    }

    // ---- Step 2: pack expanded chunks into parts ----
    const parts = [];
    let current = '';
    let currentTokens = 0;

    for (const chunkContent of expanded) {
        const chunkTokens = estimateStructTokens(chunkContent);

        if (current === '') {
            current = chunkContent;
            currentTokens = chunkTokens;
        } else if (currentTokens + chunkTokens <= target) {
            current += chunkContent;
            currentTokens += chunkTokens;
        } else {
            parts.push({ content: current, tokens: currentTokens });
            current = chunkContent;
            currentTokens = chunkTokens;
        }
    }

    if (current !== '') {
        parts.push({ content: current, tokens: currentTokens });
    }

    // ---- Step 3: rebalance so ONLY the last part is small ----
    // If there are at least two parts and the first part is under
    // the target, move line-boundary sub-chunks from the FRONT of
    // the second part into the first part until the first part
    // reaches (or just passes) the target budget. This preserves
    // line boundaries (never cuts mid-line) and leaves the small
    // remainder at the END (the last part), which is the expected
    // "last part finishes early" behavior.
    //
    // We iterate because after moving some content the second part
    // may become the new "first small part" compared to the third
    // part, so we keep going forward until everything except the
    // last part is at or just under the target.
    if (parts.length >= 2) {
        // Rebalance every part except the LAST one by pulling
        // line-aligned content from the part immediately after it.
        for (let i = 0; i < parts.length - 1; i++) {
            // Only rebalance a part that is UNDER the target and
            // whose follower has content to spare.
            while (parts[i].tokens < target && parts[i + 1].tokens > 0) {
                // How many more tokens the current part can absorb.
                const room = target - parts[i].tokens;
                if (room <= 0) break;

                // Split the follower into lines so we can take the
                // smallest possible front chunk that fits in `room`.
                const followerLines = parts[i + 1].content.split('\n');

                // Find how many leading lines fit into `room` tokens.
                let takeCount = 0;
                let takeChars = 0;
                const roomChars = room * SPLIT_CHARS_PER_TOKEN;

                for (let l = 0; l < followerLines.length; l++) {
                    const lineLen = followerLines[l].length + 1;
                    if (takeChars + lineLen > roomChars) break;
                    takeChars += lineLen;
                    takeCount++;
                }

                // If not even ONE line fits, stop - the follower's
                // first line alone exceeds the remaining room (this
                // happens with extremely long single lines). Keep
                // the part as-is; the last part will simply be the
                // one that carries the remainder.
                if (takeCount === 0) break;

                // Do not consume the ENTIRE follower - if we would
                // take everything, we lose the "last part" we are
                // trying to leave small. Stop one line short so the
                // follower still exists.
                if (takeCount >= followerLines.length) {
                    takeCount = followerLines.length - 1;
                    if (takeCount <= 0) break;

                    // Recompute takeChars for the reduced takeCount.
                    takeChars = 0;
                    for (let l = 0; l < takeCount; l++) {
                        takeChars += followerLines[l].length + 1;
                    }
                }

                // Move the chosen leading lines from the follower
                // into the current part.
                let moved = '';
                for (let l = 0; l < takeCount; l++) {
                    moved += followerLines[l];
                    if (l < takeCount - 1) moved += '\n';
                }
                // Preserve the newline that separated the moved
                // block from the remainder.
                moved += '\n';

                const remainderLines = followerLines.slice(takeCount);
                let remainder = '';
                for (let l = 0; l < remainderLines.length; l++) {
                    remainder += remainderLines[l];
                    if (l < remainderLines.length - 1) remainder += '\n';
                }

                // Apply the transfer.
                parts[i].content += moved;
                parts[i].tokens = estimateStructTokens(parts[i].content);

                parts[i + 1].content = remainder;
                parts[i + 1].tokens = estimateStructTokens(parts[i + 1].content);

                // Guard: if the follower has become empty, drop it
                // so we do not end up with an empty last part.
                if (parts[i + 1].tokens === 0) {
                    parts.splice(i + 1, 1);
                    break;
                }
            }
        }
    }

    return parts;
}

// Build the AI notice that is PREPENDED to PART 1 only. It tells
// the AI that the code is coming in N parts so it waits for all of
// them before making any changes.
function buildPartsNotice(totalParts) {
    const rule = '='.repeat(50);
    let notice = '';
    notice += `${rule}\n`;
    notice += `NOTICE: CODE IS SENT IN MULTIPLE PARTS\n`;
    notice += `${rule}\n\n`;
    notice += `This code is being sent in ${totalParts} parts due to size limits.\n`;
    notice += `You are currently reading PART 1 of ${totalParts}.\n`;
    notice += `You will receive parts 2 through ${totalParts} in subsequent messages.\n\n`;
    notice += `IMPORTANT: Please wait until you have received ALL ${totalParts} parts\n`;
    notice += `before making any changes or providing any code modifications.\n`;
    notice += `The complete picture is only visible when all parts have been read.\n\n`;
    notice += `${rule}\n\n`;
    return notice;
}

// ============================================================
//  Generate the "100% WORKING CODE" safety warning block.
//
//  This is a REINFORCEMENT / ATTENTION message that is injected
//  at the top of every AI instruction template. Its sole purpose
//  is to make very explicit to the AI that the current codebase
//  is fully functional and that any regression is unacceptable.
//
//  Purely additive: this function only returns a string. It does
//  not touch any existing behavior anywhere.
// ============================================================
function generateSafetyWarning() {
    const rule = '#'.repeat(78);
    let warning = '';

    warning += `${rule}\n`;
    warning += `#\n`;
    warning += `#  !!!   CRITICAL WARNING  -  THE CODE IS 100% WORKING   !!!\n`;
    warning += `#\n`;
    warning += `${rule}\n
`;

    warning += `THE EXISTING CODE IN THIS PROJECT IS 100% WORKING AND FULLY FUNCTIONAL.\n`;
    warning += `Every feature, function, and behavior currently operates correctly, and the
`;
    warning += `user depends on it. Breaking or altering this working behavior is NOT
`;
    warning += `acceptable under any circumstance.\n
`;

    warning += `BEFORE YOU WRITE ANY SINGLE LINE OF CODE, INTERNALIZE THESE RULES:\n
`;

    warning += `1. SURGICAL CHANGES ONLY
`;
    warning += `   Apply ONLY the changes explicitly requested in the USER REQUEST above.\n`;
    warning += `   Nothing more. Do not expand scope. Do not "improve" unrelated code.\n
`;

    warning += `2. DO NOT REFACTOR / RENAME / REORGANIZE
`;
    warning += `   Do NOT rename variables, functions, parameters, or files. Do NOT
`;
    warning += `   reorder imports, functions, or statements "for cleanliness". Do NOT
`;
    warning += `   reformat or change whitespace of code you were not asked to touch.\n
`;

    warning += `3. DO NOT REMOVE OR "SIMPLIFY" WORKING CODE
`;
    warning += `   Any line, branch, function, or check that works today MUST still work
`;
    warning += `   after your change. Never delete code because it "looks redundant".\n
`;

    warning += `4. DO NOT CHANGE EXISTING BEHAVIOR
`;
    warning += `   Preserve ALL existing: return values, error handling, edge cases,\n`;
    warning += `   console output, side effects, defaults, and control flow - unless
`;
    warning += `   the request explicitly asks to change them.\n
`;

    warning += `5. NO NEW DEPENDENCIES OR ABSTRACTIONS
`;
    warning += `   Do NOT add packages, patterns, helpers, or layers the request did not
`;
    warning += `   ask for. Do NOT introduce changes nobody requested.\n
`;

    warning += `6. PRESERVE PUBLIC INTERFACES
`;
    warning += `   Function signatures, exported names, command-line flags, config keys,\n`;
    warning += `   and any interface used by other files MUST remain compatible.\n
`;

    warning += `7. SMALLEST POSSIBLE DIFF
`;
    warning += `   If two solutions achieve the requested change, choose the one with the
`;
    warning += `   smaller and safer diff. Minimal change = maximum safety.\n
`;

    warning += `8. WHEN IN DOUBT, DO NOT TOUCH
`;
    warning += `   If you are not 100% certain that a modification is safe AND required,\n`;
    warning += `   leave the existing code untouched. Never guess-destroy working code.\n
`;

    warning += `A change that "looks cleaner" but alters behavior is a REGRESSION, not
`;
    warning += `an improvement. Regressions break working software. That is a FAILURE.\n
`;

    warning += `${rule}\n
`;

    return warning;
}

// ============================================================
//  Generate the FINAL ATTENTION block appended at the VERY END
//  of struct.txt when the TAGGED REPLACEMENTS output format
//  ("tag replace mode") is used.
//
//  Its purpose is a last-minute safety reminder about the three
//  highest-risk mistakes an AI makes in tag mode:
//    1. wrong replace-tags schema
//    2. fabricated / paraphrased ORIGINAL parts
//    3. getting stuck half-way through the generation
//
//  Purely additive: this only returns a string. It does not
//  touch any existing behavior anywhere.
// ============================================================
function generateReplaceTagsCaution() {
    const rule = '-'.repeat(50);
    let caution = '';

    caution += `${rule}\n`;
    caution += `FINAL ATTENTION - REPLACE TAGS SAFETY\n`;
    caution += `${rule}\n\n`;
    caution += `Before you finalize your response, verify these last points:\n\n`;
    caution += `  * REPLACE TAGS SCHEMA: Every replacement you emit MUST use the\n`;
    caution += `    [CODEREPLACER-START] / [NEW-REPLACE-START] / [ORIGINAL-START]\n`;
    caution += `    ... [/ORIGINAL-END] / [REPLACE-START] ... [/REPLACE-END] /\n`;
    caution += `    [/NEW-REPLACE-END] / [/CODEREPLACER-END] schema exactly as\n`;
    caution += `    specified in the OUTPUT FORMAT section above. Do not invent\n`;
    caution += `    tag names, do not mix them, do not leave any tag open.\n\n`;
    caution += `  * ORIGINAL PARTS: The [ORIGINAL-START] ... [/ORIGINAL-END]\n`;
    caution += `    block MUST contain the EXACT original text from the file\n`;
    caution += `    (including whitespace and line breaks). Do NOT paraphrase,\n`;
    caution += `    summarize, reformat, truncate, or fabricate the original\n`;
    caution += `    content - the replacement will be rejected if it does not\n`;
    caution += `    match the actual file byte-for-byte.\n\n`;
    caution += `  * DO NOT GET STUCK IN THE MIDDLE OF THE GENERATION: Finish\n`;
    caution += `    every replacement block you start. Never leave a tag\n`;
    caution += `    unclosed, a block half-written, or a file partially updated.\n`;
    caution += `    If a change is too large for one block, split it into\n`;
    caution += `    multiple complete [NEW-REPLACE-START] blocks - do NOT stop\n`;
    caution += `    the response half-way through.\n\n`;
    caution += `  * STANDALONE RESPONSE: Every response MUST be complete and\n`;
    caution += `    self-contained. Include ALL replacements needed to satisfy\n`;
    caution += `    the request - never rely on a previous response, and never\n`;
    caution += `    reference a message you did not receive.\n\n`;
    caution += `${rule}\n`;

    return caution;
}

// ============================================================
//  Check if file is a JavaScript/TypeScript file
// ============================================================
function isJavaScriptFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'].includes(ext);
}

// ============================================================
//  Import resolution helpers
//
//  These let the interactive browser auto-select files that a
//  JavaScript/TypeScript file imports, recursively. They are
//  purely additive: existing selection logic (selectFile,
//  deselectFile, toggleFile, ...) is reused unchanged.
// ============================================================

// Extract every import/require/export-from specifier from JS source.
// Handles:
//   import X from '...' / import { ... } from '...' / import '...'
//   import type { ... } from '...' (TS)
//   export * from '...' / export { ... } from '...'
//   const X = require('...')  (CommonJS)
//   import('...') / require('...')  (dynamic)
function extractImportSpecifiers(content) {
    const specifiers = new Set();
    let m;

    // Static ES module imports (works across multi-line forms).
    const staticImport = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
    while ((m = staticImport.exec(content)) !== null) specifiers.add(m[1]);

    // Re-exports: export { X } from '...' / export * from '...'
    const exportFrom = /^\s*export\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/gm;
    while ((m = exportFrom.exec(content)) !== null) specifiers.add(m[1]);

    // CommonJS require('...')
    const requireCall = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = requireCall.exec(content)) !== null) specifiers.add(m[1]);

    // Dynamic import('...')
    const dynamicImport = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = dynamicImport.exec(content)) !== null) specifiers.add(m[1]);

    return [...specifiers];
}

// Resolve an import specifier relative to the importing file.
// Returns an absolute path if a real file exists, otherwise null.
// Bare specifiers (node_modules, package names) are skipped - we
// cannot know where they live without the Node resolver.
async function resolveImportSpecifier(specifier, fromFile) {
    if (typeof specifier !== 'string' || specifier.length === 0) return null;

    // Skip bare package specifiers - we can't resolve them safely.
    if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
        return null;
    }

    const baseDir = path.dirname(fromFile);
    const resolved = specifier.startsWith('/')
        ? specifier
        : path.resolve(baseDir, specifier);

    const candidates = [resolved];

    // If the specifier has no extension, try the standard JS/TS
    // extensions and index files (same order Node/TS use).
    if (!path.extname(resolved)) {
        const exts = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.json'];
        for (const ext of exts) candidates.push(resolved + ext);
        for (const ext of exts) candidates.push(path.join(resolved, 'index' + ext));
    }

    for (const candidate of candidates) {
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile()) return candidate;
        } catch {
            // Try the next candidate.
        }
    }

    return null;
}

// Recursively collect a file and everything it imports.
//   maxDepth = 0        -> only the file itself
//   maxDepth = 1        -> the file + its direct imports (default)
//   maxDepth = Infinity -> full import graph
// Cycles are handled via the `visited` set (dedup + termination).
async function collectImportedFiles(filePath, maxDepth, visited = new Set()) {
    if (visited.has(filePath)) return [];
    visited.add(filePath);

    const collected = [filePath];

    if (maxDepth <= 0) return collected;
    if (!isJavaScriptFile(filePath)) return collected;

    let content;
    try {
        content = await fs.readFile(filePath, 'utf8');
    } catch {
        return collected;
    }

    const specifiers = extractImportSpecifiers(content);

    for (const spec of specifiers) {
        const resolved = await resolveImportSpecifier(spec, filePath);
        if (!resolved || visited.has(resolved)) continue;
        const nested = await collectImportedFiles(resolved, maxDepth - 1, visited);
        collected.push(...nested);
    }

    return collected;
}

// ============================================================
//  Generate struct file from a list of absolute paths
// ============================================================
async function generateStruct(filePaths, outputFileName = 'struct.txt', options = {}) {
    if (structDefaultSplit && options.splitEnabled === undefined) {
        options = { ...options, ...structDefaultSplit };
    }
    const {
        includeInstructions = false,
        userDemand = '',
        outputFormat = 'full',
        parsedFiles = null,
        referenceOnlyFiles = new Set(),  // NEW: set of paths marked as reference-only
        deepthinkInstruction = false,    // NEW: opt-in deep-thinking <thinking> instruction
        deepthinkBudget = 4000,          // NEW: token budget for the <thinking> block
        deepthinkStrategy = 'auto',      // NEW: reasoning strategy ('auto'|'socratic'|...|'custom')
        deepthinkCustomStrategy = '',    // NEW: free-text strategy when deepthinkStrategy === 'custom'
        splitEnabled = false,            // NEW: split struct into multiple parts
        splitMode = 'tokens',            // NEW: 'tokens' | 'parts'
        splitTokensPerPart = 27000,      // NEW: token budget per part (when splitMode='tokens')
        splitPartsCount = 5,             // NEW: number of parts (when splitMode='parts')
    } = options;

    let structContent = '';
    const needsPathEnforcement = hasSpecialPathPattern(filePaths.map(maskPath));

    if (includeInstructions) {
        structContent += `${'='.repeat(50)}\n`;
        structContent += `AI INSTRUCTIONS
`;
        structContent += `${'='.repeat(50)}\n`;

        structContent += `You are an AI assistant helping with code modifications.\n`;
        structContent += `Below are the current contents of the selected files.\n`;
        structContent += `Your task is to apply the following user request:\n
`;
        // USER REQUEST now starts on the same line as the label.
        structContent += `USER REQUEST: ${userDemand}\n
`;

        // DEEP-THINKING INSTRUCTION: only emitted when the user enabled
        // the "deepthink" step in the customize wizard. Default is OFF.
        // The block is fully parameterized by the chosen token budget
        // and reasoning strategy, and - when a custom strategy was
        // typed - embeds the user's own strategy text so the AI follows
        // it verbatim.
        if (deepthinkInstruction) {
            structContent += generateDeepThinkInstruction(deepthinkBudget, deepthinkStrategy);

            if (deepthinkStrategy === 'custom' && deepthinkCustomStrategy && deepthinkCustomStrategy.trim()) {
                structContent += `${'-'.repeat(50)}\n`;
                structContent += `CUSTOM STRATEGY (follow this exactly)\n`;
                structContent += `${'-'.repeat(50)}\n\n`;
                structContent += deepthinkCustomStrategy.trim() + '\n\n';
                structContent += `${'-'.repeat(50)}\n\n`;
            }
        }

        // Reinforce to the AI that the codebase is 100% working and
        // that any regression is unacceptable. Placed BEFORE the path
        // enforcement / parsed files sections so the AI reads it first.
        structContent += generateSafetyWarning();

        if (needsPathEnforcement) {
            structContent += generatePathEnforcement(filePaths.map(maskPath), outputFormat);
        }

        if (parsedFiles && parsedFiles.size > 0) {
            structContent += `${'!'.repeat(50)}\n`;
            structContent += `⚠️  WARNING: PARSED FILES DETECTED
`;
            structContent += `${'!'.repeat(50)}\n
`;
            structContent += `The following files have been PARSED using CodeParser.\n`;
            structContent += `This means their content has been FILTERED - only selected
`;
            structContent += `portions are shown below.\n
`;
            structContent += `CRITICAL RULE - SURGICAL REPLACEMENTS (DO NOT CROSS CONTAINERS):\n`;
            structContent += `The parsed content below is a FILTERED/CUT view of the original file, so it is
`;
            structContent += `NOT contiguous with the real file on disk. Every replacement MUST stay inside a
`;
            structContent += `single main class / interface / enum:\n`;
            structContent += `  - A single [ORIGINAL-START]/[/ORIGINAL-END] block must NEVER start inside one
`;
            structContent += `    class/interface/enum and end inside another.\n`;
            structContent += `  - NEVER include a container's closing brace together with the next container's opening.\n`;
            structContent += `  - If a change touches multiple classes/interfaces, emit a SEPARATE
`;
            structContent += `    [NEW-REPLACE-START] block for EACH container (and per member when possible).\n`;
            structContent += `  - Keep the ORIGINAL block as small and as unique as possible.\n`;
            structContent += `This prevents a wide replacement from cutting or merging unrelated
`;
            structContent += `classes/interfaces in the actual (unfiltered) file.\n
`;
            for (const [filePath, info] of parsedFiles.entries()) {
                structContent += `  PARSED FILE: ${maskPath(filePath)}\n`;
                structContent += `  Original size: ${formatNumber(info.originalSize)} bytes | Parsed size: ${formatNumber(info.parsedSize)} bytes
`;
                structContent += `  Stats: ${info.stats.containers} containers, ${info.stats.functions} functions, ${info.stats.totalMembers} members
`;
                if (info.notes && info.notes.length > 0) {
                    structContent += `  Notes:\n`;
                    info.notes.forEach(note => structContent += `    • ${note}\n`);
                }
                structContent += `\n`;
            }
            if (outputFormat === 'codeonly') {
                structContent += `IMPORTANT: For this task, output FULL CODE ONLY.\n`;
                structContent += `Do NOT use the [CODEREPLACER] tag schema. Do NOT abbreviate.\n`;
                structContent += `The parsed content shown is a FILTERED version - the actual
`;
                structContent += `file on disk contains MORE code than what is shown. Your full-code
`;
                structContent += `output must reflect the complete file as it should be after changes.\n
`;
            } else {
                structContent += `IMPORTANT: When making replacements in these files, use the
`;
                structContent += `[CODEREPLACER] tagged format. The parsed content shown is a
`;
                structContent += `FILTERED version - the actual file on disk contains MORE code
`;
                structContent += `than what is shown. Replacements must target the EXACT original
`;
                structContent += `text in the actual file.\n
`;
            }
            structContent += `${'!'.repeat(50)}\n
`;
        }

        // NEW: mention reference-only files in instructions
        if (referenceOnlyFiles.size > 0) {
            structContent += `${'*'.repeat(50)}\n`;
            structContent += `ℹ️  REFERENCE-ONLY FILES
`;
            structContent += `${'*'.repeat(50)}\n
`;
            structContent += `The following files are provided for CONTEXT ONLY.\n`;
            structContent += `DO NOT modify them, do not propose changes to them.\n`;
            structContent += `Use them only to understand the surrounding code.\n
`;
            for (const refFile of referenceOnlyFiles) {
                structContent += `  REFERENCE ONLY: ${refFile}\n`;
            }
            structContent += `\n${'*'.repeat(50)}\n
`;
        }

        if (outputFormat === 'full') {
            structContent += `OUTPUT FORMAT: FULL FILES
`;
            structContent += `Provide the complete new content for EVERY file that requires changes.\n`;
            structContent += `Do not abbreviate or omit any parts. Output each file's entire content.\n`;
            structContent += `Use the same file path headers as provided below.\n
`;
        } else if (outputFormat === 'tagged') {
            structContent += `OUTPUT FORMAT: TAGGED REPLACEMENTS (CODEREPLACER)\n`;
            structContent += `Use the following tag structure to specify replacements within files:\n
`;
            structContent += `[CODEREPLACER-START]\n`;
            structContent += `PATH='<absolute path to file>'\n`;
            structContent += `[NEW-REPLACE-START]\n`;
            structContent += `[ORIGINAL-START]\n`;
            structContent += `<exact original text to replace>\n`;
            structContent += `[/ORIGINAL-END]\n`;
            structContent += `[REPLACE-START]\n`;
            structContent += `<replacement text>\n`;
            structContent += `[/REPLACE-END]\n`;
            structContent += `[/NEW-REPLACE-END]\n`;
            structContent += `[/CODEREPLACER-END]\n
`;
            structContent += `You can include multiple [NEW-REPLACE-START] blocks for multiple replacements in the same file.\n`;
            structContent += `Ensure the original text exactly matches the file content (including whitespace).\n`;
            structContent += `CRITICAL: In PATH='...', copy the path EXACTLY from the FILE: header.\n`;
            structContent += `Verify each character matches before outputting.\n
`;
            structContent += `CRITICAL RULE - STANDALONE REPLACEMENTS:\n`;
            structContent += `EVERY response with [CODEREPLACER] tags must be COMPLETE and STANDALONE.\n`;
            structContent += `Treat each response as if it will be applied to a FRESH copy of the original files.\n`;
            structContent += `You must include ALL replacements needed to fully implement the user's request - even if
`;
            structContent += `you previously provided them in an earlier message. NEVER reference or rely on
`;
            structContent += `previous responses. Imagine the user has just run 'git restore .' before applying your
`;
            structContent += `tags. If a replacement depends on another replacement, INCLUDE BOTH in the same response.\n`;
            structContent += `A response containing only partial or incremental changes is INVALID and will fail.\n
`;
        } else if (outputFormat === 'both') {
            structContent += `OUTPUT FORMAT: BOTH FULL FILES AND TAGGED REPLACEMENTS
`;
            structContent += `You may provide either full file contents or tagged replacements, as appropriate.\n`;
            structContent += `For each file, decide which method is cleaner and use that.\n`;
            structContent += `Clearly separate the two approaches if mixed.\n`;
            structContent += `CRITICAL: Regardless of format, preserve the exact path in all outputs.\n
`;
            structContent += `CRITICAL RULE - STANDALONE REPLACEMENTS:\n`;
            structContent += `EVERY response with [CODEREPLACER] tags must be COMPLETE and STANDALONE.\n`;
            structContent += `Treat each response as if it will be applied to a FRESH copy of the original files.\n`;
            structContent += `You must include ALL replacements needed to fully implement the user's request - even if
`;
            structContent += `you previously provided them in an earlier message. NEVER reference or rely on
`;
            structContent += `previous responses. Imagine the user has just run 'git restore .' before applying your
`;
            structContent += `tags. If a replacement depends on another replacement, INCLUDE BOTH in the same response.\n`;
            structContent += `A response containing only partial or incremental changes is INVALID and will fail.\n
`;
        } else if (outputFormat === 'codeonly') {
            structContent += `OUTPUT FORMAT: FULL CODE ONLY (NO TAGS, NO ABBREVIATIONS)\n`;
            structContent += `Provide the complete, entire code for EVERY file that requires changes.\n`;
            structContent += `You MUST NOT use the [CODEREPLACER] tag schema or any other tag/replacement format.\n`;
            structContent += `Output only the raw, full source code for each file.\n\n`;

            structContent += `${'!'.repeat(78)}\n`;
            structContent += `!!                     ABSOLUTE RULE - NO EXCEPTIONS                       !!\n`;
            structContent += `${'!'.repeat(78)}\n\n`;
            structContent += `The ENTIRE file MUST be written, from the FIRST line to the LAST line.\n`;
            structContent += `Do NOT stop early. Do NOT skip ANY section. Do NOT collapse ANY block.\n`;
            structContent += `Do NOT use ANY form of shorthand, abbreviation, elision, or placeholder.\n`;
            structContent += `If the file is 5000 lines, you MUST output all 5000 lines.\n`;
            structContent += `If the file is 20000 lines, you MUST output all 20000 lines.\n`;
            structContent += `There is NO size limit. There is NO excuse for truncation.\n`;
            structContent += `A partial file is WORSE than no file - it is a FAILURE.\n\n`;
            structContent += `${'!'.repeat(78)}\n\n`;

            structContent += `STRICT RULES - THE FOLLOWING ARE STRICTLY FORBIDDEN:\n`;
            structContent += `- Do NOT use any tag schema (no [CODEREPLACER], no [ORIGINAL-START], etc.).\n`;
            structContent += `- Do NOT abbreviate the code in ANY way.\n`;
            structContent += `- Do NOT use placeholders such as "...", "// ...", "// existing code",\n`;
            structContent += `  "// rest is unchanged", "/* unchanged */", "// same as before", "// unchanged",\n`;
            structContent += `  "// code continues", "// (rest of code)", "// todo", "/* ... */",\n`;
            structContent += `  "// [rest of file unchanged]", "<same as before>", "<original code>",\n`;
            structContent += `  or any equivalent shortcut.\n`;
            structContent += `- Do NOT summarize, truncate, or skip any part of the code.\n`;
            structContent += `- Do NOT write things like "code continues here" or "(unchanged)".\n`;
            structContent += `- Do NOT write only the modified portions - you MUST write EVERY line.\n`;
            structContent += `- Do NOT collapse multiple functions/classes/methods into "...".\n`;
            structContent += `- Do NOT replace large blocks with comments like "// implementation here".\n`;
            structContent += `- Do NOT write "the rest is the same" - it is NOT acceptable.\n`;
            structContent += `- Output the ENTIRE file from the first line to the last line, in full.\n`;
            structContent += `- Include all imports, comments, functions, classes, and everything else.\n`;
            structContent += `- Include every helper, every branch, every edge-case, every comment.\n\n`;

            structContent += `MANDATORY PRE-OUTPUT VERIFICATION (do this for EVERY file):\n`;
            structContent += `  1. Count the lines in the ORIGINAL file (from the FILE: section below).\n`;
            structContent += `  2. Count the lines you are about to output.\n`;
            structContent += `  3. If your output has FEWER lines than the original (unless you were\n`;
            structContent += `     explicitly asked to remove code), STOP and write the full file.\n`;
            structContent += `  4. Verify the LAST line of the original file appears in your output.\n`;
            structContent += `  5. Verify the FIRST line (imports / header) appears in your output.\n`;
            structContent += `  6. Verify there are NO "..." placeholders anywhere in your output.\n`;
            structContent += `  7. Only after ALL checks pass may you finish the file.\n\n`;

            structContent += `MANDATORY POST-OUTPUT SELF-CHECK (do this for EVERY file):\n`;
            structContent += `  Before moving to the next file, re-read your own output and ask:\n`;
            structContent += `    - Did I include EVERY original line, or did I skip something?\n`;
            structContent += `    - Did I use any abbreviation? (If yes -> rewrite the file.)\n`;
            structContent += `    - Does my output LOOK like the original but with my changes?\n`;
            structContent += `    - Is the closing brace of the file present?\n`;
            structContent += `  If ANY answer is wrong, REWRITE THE ENTIRE FILE from scratch.\n\n`;

            structContent += `For each file, start the code block with the exact same file path header\n`;
            structContent += `as provided below (FILE: <path>) so it is clear which code belongs to which file.\n\n`;
            structContent += `CRITICAL: The output MUST be complete, runnable, unabbreviated code.\n`;
            structContent += `Any abbreviation or omission makes the response INVALID and it will fail.\n`;
            structContent += `A response that skips any line of any file is a HARD FAILURE.\n`;
            structContent += `A response that uses "..." or "// unchanged" anywhere is a HARD FAILURE.\n`;
            structContent += `A response that writes fewer lines than the original (with only requested\n`;
            structContent += `changes applied) is a HARD FAILURE and will be rejected.\n\n`;
        }

        structContent += `${'='.repeat(50)}\n
`;
    }

    for (const filePath of filePaths) {
        try {
            const content = await fs.readFile(filePath, 'utf8');

            structContent += `${'='.repeat(50)}\n`;
            structContent += `FILE: ${maskPath(filePath)}\n`;
            structContent += `${'='.repeat(50)}\n`;

            // NEW: add reference-only note if applicable
            if (referenceOnlyFiles.has(filePath)) {
                structContent += `[NOTE: This file is for REFERENCE/CONTEXT ONLY - DO NOT MODIFY]\n`;
            }

            const parsedInfo = parsedFiles?.get(filePath);
            if (parsedInfo) {
                structContent += `[NOTE: This file has been PARSED - showing FILTERED content only]\n`;
                structContent += parsedInfo.parsedContent;
                if (!parsedInfo.parsedContent.endsWith('\n')) structContent += '\n';
            } else {
                structContent += content;
                if (!content.endsWith('\n')) structContent += '\n';
            }
            
            structContent += '\n';
        } catch (err) {
            console.error(`\nError reading ${filePath}: ${err.message}`);
        }
    }

    // ============================================================
    //  FINAL ATTENTION for TAGGED REPLACEMENTS mode.
    //
    //  Appended AFTER ALL files so it lands as the very LAST
    //  content of struct.txt. Only emitted when the user chose
    //  the "tag replace mode" (outputFormat === 'tagged') and
    //  the AI instructions block is enabled (the caution only
    //  makes sense as part of the instructions context).
    //
    //  Additive: purely appends a string to structContent before
    //  the write phase. No existing behavior is changed.
    // ============================================================
    if (includeInstructions && outputFormat === 'tagged') {
        structContent += generateReplaceTagsCaution();
    }

    // ============================================================
    //  WRITE PHASE
    //
    //  When splitEnabled is true, the generated struct is split
    //  into multiple part files inside a dedicated directory
    //  (struct_parts/). The split is FILE-BOUNDARY-AWARE first,
    //  and any single file that on its own exceeds the target
    //  is further cut at LINE boundaries so no part grossly
    //  exceeds the per-part token budget. The first part is
    //  prepended with a notice telling the AI that the code
    //  arrives in N parts. When splitEnabled is false, the
    //  existing single-file behaviour is preserved exactly.
    //
    //  After packing, a rebalance pass moves line-aligned
    //  sub-chunks forward (first -> second -> third ...) so that
    //  every part EXCEPT the last is filled up to the target.
    //  The LAST part is the only one that may be smaller than the
    //  target - this is the expected "last part finishes early"
    //  behavior the user asked for.
    // ============================================================
    if (splitEnabled) {
        // Compute the total struct tokens (informative only).
        const totalStructTokens = estimateStructTokens(structContent);

        // Determine the target tokens-per-part from the chosen mode.
        // Mode 'parts': ceil(total / parts). Mode 'tokens': user value.
        let targetTokensPerPart;
        if (splitMode === 'parts') {
            const safeParts = Math.max(1, parseInt(splitPartsCount, 10) || 1);
            targetTokensPerPart = Math.ceil(totalStructTokens / safeParts);
        } else {
            targetTokensPerPart = Math.max(1, parseInt(splitTokensPerPart, 10) || 20000);
        }

        const parts = splitContentIntoParts(structContent, targetTokensPerPart);

        const dirName = 'struct_parts';
        try {
            await fs.mkdir(dirName, { recursive: true });
        } catch (err) {
            console.error(`\nError creating directory "${dirName}": ${err.message}`);
            process.exit(1);
        }

        // Remove any stale struct_part_N.txt files so leftover parts
        // from a previous run with a different part count don't linger.
        try {
            const existing = await fs.readdir(dirName);
            for (const f of existing) {
                if (/^struct_part_\d+\.txt$/.test(f)) {
                    try { await fs.unlink(path.join(dirName, f)); } catch { /* ignore */ }
                }
            }
        } catch { /* directory just created - nothing to clean */ }

        // Write each part. Part 1 gets the multi-part notice prepended.
        for (let i = 0; i < parts.length; i++) {
            let partContent = parts[i].content;

            if (i === 0) {
                partContent = buildPartsNotice(parts.length) + partContent;
            }

            const partFileName = path.join(dirName, `struct_part_${i + 1}.txt`);
            await fs.writeFile(partFileName, partContent, 'utf8');

            const partTokens = estimateStructTokens(partContent);
            console.log(
                `  Part ${i + 1}/${parts.length}: ${partFileName} ` +
                `(${formatNumber(partTokens)} tokens)`
            );
        }

        console.log(`\nStruct split into ${parts.length} part(s) in: ${path.resolve(dirName)}`);
    } else {
        // Existing single-file behavior - untouched.
        await fs.writeFile(outputFileName, structContent, 'utf8');
        console.log(`\nStruct file written to: ${path.resolve(outputFileName)}`);
    }
    
    if (needsPathEnforcement && includeInstructions) {
        console.log(`\n${YELLOW}⚠️  Path preservation enforcement added - paths with ._/ patterns detected${RESET}`);
    }
    
    if (parsedFiles && parsedFiles.size > 0) {
        console.log(`\n${MAGENTA}🔍 Parsed ${parsedFiles.size} JavaScript file(s) with CodeParser${RESET}`);
    }
    
    if (referenceOnlyFiles.size > 0) {
        console.log(`\n${MAGENTA}ℹ️  Marked ${referenceOnlyFiles.size} file(s) as reference-only${RESET}`);
    }
}

// ============================================================
//  Save session state (files + options + parsing selections) as
//  JSON in /tmp. This captures EXACTLY what the interactive flow
//  produced, so `node Struct.js <savename>` can regenerate the
//  SAME struct from the LATEST file contents on disk.
// ============================================================
async function saveState(state, saveName) {
    const temporaryDirectory = os.tmpdir();
    const savePath = path.join(temporaryDirectory, saveName);

    await fs.writeFile(savePath, JSON.stringify(state, null, 2), 'utf8');
    console.log(`Session state saved to: ${savePath}`);
    console.log(`To regenerate later: node Struct.js ${saveName}`);

    return savePath;
}

// ============================================================
//  Load session state from a savename file in /tmp.
//  Supports BOTH:
//    - new JSON format (full state: files + options + parsing)
//    - legacy plain-text format (one path per line)
//  Legacy saves are upgraded to a minimal state object so older
//  save files keep working.
// ============================================================
async function loadState(saveName) {
    const temporaryDirectory = os.tmpdir();
    const savePath = path.join(temporaryDirectory, saveName);
    const data = await fs.readFile(savePath, 'utf8');

    // New format: JSON object with a `files` array.
    try {
        const parsed = JSON.parse(data);
        if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            Array.isArray(parsed.files)
        ) {
            return {
                files: parsed.files,
                includeInstructions: !!parsed.includeInstructions,
                userDemand: parsed.userDemand || '',
                outputFormat: parsed.outputFormat || 'full',
                parsed: parsed.parsed && typeof parsed.parsed === 'object' ? parsed.parsed : {},
                referenceOnly: Array.isArray(parsed.referenceOnly) ? parsed.referenceOnly : [],
                deepthinkInstruction: !!parsed.deepthinkInstruction,
                deepthinkBudget: Number.isFinite(parsed.deepthinkBudget) ? parsed.deepthinkBudget : 4000,
                deepthinkStrategy: typeof parsed.deepthinkStrategy === 'string' ? parsed.deepthinkStrategy : 'auto',
                deepthinkCustomStrategy: typeof parsed.deepthinkCustomStrategy === 'string' ? parsed.deepthinkCustomStrategy : '',
                splitEnabled: !!parsed.splitEnabled,
                splitMode: typeof parsed.splitMode === 'string' ? parsed.splitMode : 'tokens',
                splitTokensPerPart: Number.isFinite(parsed.splitTokensPerPart) ? parsed.splitTokensPerPart : 27000,
                splitPartsCount: Number.isFinite(parsed.splitPartsCount) ? parsed.splitPartsCount : 5,
            };
        }
    } catch {
        // Not JSON - fall through to legacy plain-text parsing.
    }

    // Legacy format: newline-separated absolute paths.
    const paths = data
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0);

    return {
        files: paths,
        includeInstructions: false,
        userDemand: '',
        outputFormat: 'full',
        parsed: {},
        referenceOnly: [],
        deepthinkInstruction: false,
        deepthinkBudget: 4000,
        deepthinkStrategy: 'auto',
        deepthinkCustomStrategy: '',
        splitEnabled: false,
        splitMode: 'tokens',
        splitTokensPerPart: 27000,
        splitPartsCount: 5,
    };
}

// ============================================================
//  Save the fixed "last" state (always overwritten - only one
//  "last" exists at any time). Used by `node Struct.js last` to
//  resume the most recent generation / customize flow.
// ============================================================
async function saveLastState(state, totalTokens = null) {
    if (structDefaultSplit && state && !state.wizard) {
        state = { ...state, ...structDefaultSplit, splitDefault: true };
    }
    try {
        const savePath = path.join(os.tmpdir(), 'struct_last.json');
        await fs.writeFile(savePath, JSON.stringify(state, null, 2), 'utf8');
        // A successful generation ends the "in progress" session; clear
        // the real-time resume file so `-r` starts fresh next time.
        await clearInProgressState();
    } catch {
        // "last" is best-effort - never abort a generation.
    }
    // Record this completed generation in the recent-generations
    // history so it can be re-loaded later (browser / wizard / L view).
    try { await saveRecentGeneration(state, totalTokens); } catch { /* best-effort */ }
}

// ============================================================
//  REAL-TIME "IN PROGRESS" SESSION STATE
//
//  Unlike `struct_last.json` (written only when a generation
//  finishes), this file is updated CONTINUOUSLY while the user
//  navigates the interactive flow - file selection changes, each
//  wizard step, and each L-view (flow configuration) edit. The
//  `node Struct.js -r` command reads it and returns to the EXACT
//  point where the user left off, even if the process was killed
//  in the middle of a wizard or the L view.
//
//  Purely additive: uses its own file (struct_inprogress.json)
//  and never touches struct_last.json / save-name behavior.
// ============================================================
async function saveInProgressState(state) {
    try {
        const savePath = path.join(os.tmpdir(), 'struct_inprogress.json');
        await fs.writeFile(savePath, JSON.stringify(state, null, 2), 'utf8');
    } catch {
        // In-progress tracking is best-effort - never abort a session.
    }
}

async function loadInProgressState() {
    try {
        const savePath = path.join(os.tmpdir(), 'struct_inprogress.json');
        return JSON.parse(await fs.readFile(savePath, 'utf8'));
    } catch {
        return null;
    }
}

async function clearInProgressState() {
    try {
        const savePath = path.join(os.tmpdir(), 'struct_inprogress.json');
        await fs.unlink(savePath);
    } catch {
        // Nothing to clear - ignore.
    }
}

// ============================================================
//  Load the fixed "last" state. Returns null when nothing has
//  been saved yet (or the file cannot be read/parsed).
// ============================================================
async function loadLastState() {
    try {
        const savePath = path.join(os.tmpdir(), 'struct_last.json');
        return JSON.parse(await fs.readFile(savePath, 'utf8'));
    } catch {
        return null;
    }
}

// ============================================================
//  RECENT GENERATIONS HISTORY
//
//  Every completed generation also records a snapshot of the
//  ORIGINAL configuration (files + options + parser selections +
//  TOTAL TOKENS at generation time - NOT the file contents) so
//  it can be re-loaded later from the browser, the customize
//  wizard or the L flow view.
//
//  When a snapshot is loaded, the CURRENT (updated) files on disk
//  are used. The saved parser selection is re-applied against the
//  current content, and any mismatch is reported as a parser
//  CONFLICT warning instead of silently reusing old content.
// ============================================================
const RECENT_HISTORY_FILE = 'struct_recent.json';
const MAX_RECENT_GENERATIONS = 20;

async function loadRecentGenerations() {
    try {
        const savePath = path.join(os.tmpdir(), RECENT_HISTORY_FILE);
        const data = await fs.readFile(savePath, 'utf8');
        const parsed = JSON.parse(data);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function saveRecentGeneration(state, totalTokens = null) {
    try {
        // Strip resume-only meta (wizard / promptFlow); keep only the
        // configuration that produced the struct.
        const record = {
            savedAt: Date.now(),
            files: Array.isArray(state.files) ? [...state.files] : [],
            includeInstructions: !!state.includeInstructions,
            userDemand: state.userDemand || '',
            outputFormat: state.outputFormat || 'full',
            parsed: state.parsed && typeof state.parsed === 'object' ? state.parsed : {},
            referenceOnly: Array.isArray(state.referenceOnly) ? [...state.referenceOnly] : [],
            deepthinkInstruction: !!state.deepthinkInstruction,
            deepthinkBudget: Number.isFinite(state.deepthinkBudget) ? state.deepthinkBudget : 4000,
            deepthinkStrategy: typeof state.deepthinkStrategy === 'string' ? state.deepthinkStrategy : 'auto',
            deepthinkCustomStrategy: typeof state.deepthinkCustomStrategy === 'string' ? state.deepthinkCustomStrategy : '',
            splitEnabled: !!state.splitEnabled,
            splitMode: typeof state.splitMode === 'string' ? state.splitMode : 'tokens',
            splitTokensPerPart: Number.isFinite(state.splitTokensPerPart) ? state.splitTokensPerPart : 27000,
            splitPartsCount: Number.isFinite(state.splitPartsCount) ? state.splitPartsCount : 5,
            totalTokens: Number.isFinite(totalTokens) ? totalTokens : null,
        };
        const history = await loadRecentGenerations();
        history.unshift(record);
        if (history.length > MAX_RECENT_GENERATIONS) history.length = MAX_RECENT_GENERATIONS;
        const savePath = path.join(os.tmpdir(), RECENT_HISTORY_FILE);
        await fs.writeFile(savePath, JSON.stringify(history, null, 2), 'utf8');
    } catch {
        // Recent history is best-effort - never abort a generation.
    }
}

// Format a past timestamp as "x seconds/minutes/hours/days ago".
function formatRelativeTime(timestampMs) {
    const diff = Date.now() - (Number.isFinite(timestampMs) ? timestampMs : Date.now());
    if (!Number.isFinite(diff) || diff < 0) return 'just now';
    const totalSeconds = Math.floor(diff / 1000);
    if (totalSeconds < 60) {
        return totalSeconds + ' second' + (totalSeconds === 1 ? '' : 's') + ' ago';
    }
    const totalMinutes = Math.floor(totalSeconds / 60);
    if (totalMinutes < 60) {
        return totalMinutes + ' minute' + (totalMinutes === 1 ? '' : 's') + ' ago';
    }
    const totalHours = Math.floor(totalMinutes / 60);
    if (totalHours < 24) {
        return totalHours + ' hour' + (totalHours === 1 ? '' : 's') + ' ago';
    }
    const totalDays = Math.floor(totalHours / 24);
    return totalDays + ' day' + (totalDays === 1 ? '' : 's') + ' ago';
}

// ============================================================
//  RECENT GENERATIONS PICKER
//
//  Raw-mode list of recent generations (newest first) with the
//  relative time, TOTAL TOKENS at generation time, whether it
//  used the code parser (and how many parsed files), plus a
//  short listing of the selected files. Resolves to the picked
//  record, or null when cancelled (Esc / B / Ctrl+C).
//
//  Like openTextEditor, this detaches any pre-existing 'data'
//  listeners and manages raw mode itself; the caller must
//  re-attach its own handler after this resolves.
// ============================================================
async function showRecentGenerationsPicker(records) {
    return new Promise(resolve => {
        const originalRawMode = !!process.stdin.isRaw;

        for (const listener of process.stdin.listeners('data')) {
            process.stdin.removeListener('data', listener);
        }

        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.setEncoding('utf8');

        let cursor = 0;
        let scrollOffset = 0;

        // Two rendered lines per entry: header line + files line.
        const LINES_PER_ENTRY = 2;
        const getMaxEntriesVisible = () =>
            Math.max(1, Math.floor(((process.stdout.rows || 24) - 8) / LINES_PER_ENTRY));

        const adjustScroll = () => {
            const max = getMaxEntriesVisible();
            if (cursor < scrollOffset) scrollOffset = cursor;
            if (cursor >= scrollOffset + max) scrollOffset = cursor - max + 1;
            const maxScroll = Math.max(0, records.length - max);
            if (scrollOffset > maxScroll) scrollOffset = maxScroll;
            if (scrollOffset < 0) scrollOffset = 0;
        };

        const render = () => {
            clearScreen();
            adjustScroll();
            const max = getMaxEntriesVisible();
            const cols = process.stdout.columns || 80;

            console.log(`${BOLD}${GREEN}=== RECENT GENERATIONS ===${RESET}`);
            console.log(`${BOLD}Loads the SAME files and re-parses the UPDATED files on disk.${RESET}`);
            console.log('─'.repeat(cols));

            if (records.length === 0) {
                console.log(`${YELLOW}No recent generations found.${RESET}`);
            } else {
                const slice = records.slice(scrollOffset, scrollOffset + max);
                slice.forEach((rec, i) => {
                    const idx = scrollOffset + i;
                    const rel = formatRelativeTime(rec.savedAt || 0);
                    const files = Array.isArray(rec.files) ? rec.files : [];
                    const parsedCount = rec.parsed ? Object.keys(rec.parsed).length : 0;
                    const refCount = Array.isArray(rec.referenceOnly) ? rec.referenceOnly.length : 0;

                    const tokensStr = Number.isFinite(rec.totalTokens)
                        ? `~${formatNumber(rec.totalTokens)} tokens`
                        : `${files.length} file(s)`;
                    const parserStr = parsedCount > 0
                        ? `${MAGENTA}with code parser${RESET} (${parsedCount})`
                        : `${YELLOW}no code parser${RESET}`;
                    const refStr = refCount > 0 ? ` | ${MAGENTA}${refCount} ref-only${RESET}` : '';

                    const headLine =
                        ` ${String(idx + 1).padStart(2, ' ')}. ${YELLOW}${rel}${RESET}  ` +
                        `${BOLD}${files.length} file(s)${RESET} | ${tokensStr} | ${parserStr}${refStr}`;

                    const shownFiles = files.slice(0, 3).map(f => path.basename(f));
                    const moreCount = files.length - shownFiles.length;
                    const filesStr = shownFiles.join(', ') + (moreCount > 0 ? `, +${moreCount} more` : '');

                    const demandRaw = rec.userDemand || '';
                    const demandFirst = demandRaw.split('\n')[0].slice(0, 60);
                    const demandStr = demandFirst
                        ? `  ${MAGENTA}"${demandFirst}${demandRaw.length > 60 ? '…' : ''}"${RESET}`
                        : '';

                    const infoLine = `     ${BOLD}files:${RESET} ${filesStr}${demandStr}`;

                    if (idx === cursor) {
                        console.log(`${REVERSE}${headLine}${RESET}`);
                        console.log(`${REVERSE}${infoLine}${RESET}`);
                    } else {
                        console.log(headLine);
                        console.log(infoLine);
                    }
                });

                if (records.length > max) {
                    const page = Math.floor(scrollOffset / max) + 1;
                    const totalPages = Math.ceil(records.length / max);
                    console.log(`─ ${BOLD}${page}${RESET}/${totalPages} ${records.length} entries`);
                }
            }

            console.log('─'.repeat(cols));
            console.log(`${BOLD}Keys:${RESET} ↑/↓ navigate | ${GREEN}Enter${RESET} load this generation | ${BLUE}B/Esc${RESET} cancel`);
        };

        const cleanup = (result) => {
            process.stdin.removeListener('data', onKey);
            process.stdout.removeListener('resize', onResize);
            process.stdin.setRawMode(originalRawMode);
            resolve(result);
        };

        const onResize = () => render();

        const onKey = (key) => {
            if (key === '\u0003' || key === '\u001b' || key === 'b' || key === 'B' || key === 'q' || key === 'Q') {
                cleanup(null);
                return;
            }
            if (key === '\u001b[A') {
                if (cursor > 0) cursor--;
                render();
                return;
            }
            if (key === '\u001b[B') {
                if (cursor < records.length - 1) cursor++;
                render();
                return;
            }
            if (key === '\u001b[5~') {
                cursor = Math.max(0, cursor - getMaxEntriesVisible());
                render();
                return;
            }
            if (key === '\u001b[6~') {
                cursor = Math.min(records.length - 1, cursor + getMaxEntriesVisible());
                render();
                return;
            }
            if (key === '\r' || key === '\n') {
                if (records.length === 0) { cleanup(null); return; }
                cleanup(records[cursor] || null);
                return;
            }
        };

        process.stdout.on('resize', onResize);
        process.stdin.on('data', onKey);
        render();
    });
}

// ============================================================
//  Regenerate struct from a saved session state.
//  - Reads the LATEST file contents from disk (files may have
//    been edited since the save).
//  - Re-applies the saved CodeParser selections by re-parsing.
//  - NEVER aborts on a single failure: missing files, empty
//    parses, or invalid selections fall back to the original
//    file content with a clear warning.
// ============================================================
async function regenerateFromState(state) {
    const {
        files = [],
        includeInstructions = false,
        userDemand = '',
        outputFormat = 'full',
        parsed = {},
        referenceOnly = [],
        deepthinkInstruction = false,
        deepthinkBudget = 4000,
        deepthinkStrategy = 'auto',
        deepthinkCustomStrategy = '',
        splitEnabled = false,
        splitMode = 'tokens',
        splitTokensPerPart = 27000,
        splitPartsCount = 5,
    } = state;

    const existingFiles = [];
    const missingFiles = [];

    // Filter files that still exist on disk.
    for (const filePath of files) {
        try {
            await fs.access(filePath);
            existingFiles.push(filePath);
        } catch {
            missingFiles.push(filePath);
        }
    }

    if (missingFiles.length > 0) {
        console.log(`\n${YELLOW}⚠️  ${missingFiles.length} saved file(s) no longer exist:${RESET}`);
        missingFiles.forEach(f => console.log(`  • ${f}`));
        console.log(`${YELLOW}These will be skipped.${RESET}\n`);
    }

    if (existingFiles.length === 0) {
        console.error('No existing files to process.');
        process.exit(1);
    }

    // Restrict reference-only to files that actually exist now.
    const existingSet = new Set(existingFiles);
    const referenceOnlyFiles = new Set(
        referenceOnly.filter(f => existingSet.has(f))
    );

    const parsedFiles = new Map();

    // Re-parse every file that had a saved parser selection.
    for (const filePath of existingFiles) {
        const parseInfo = parsed[filePath];
        if (!parseInfo || !parseInfo.selection) continue;

        try {
            CodeParser.parse(filePath);
            const summary = CodeParser.getSummary();
            const filtered = CodeParser.generateFiltered(parseInfo.selection);
            const report = CodeParser.getLastReport();
            const validation = report.validation || { ok: true, issues: [] };
            const notes = report.notes || [];
            const originalContent = await fs.readFile(filePath, 'utf8');

            if (filtered && filtered.trim()) {
                parsedFiles.set(filePath, {
                    parsedContent: filtered,
                    originalSize: originalContent.length,
                    parsedSize: filtered.length,
                    stats: summary,
                    notes,
                    validation,
                });

                console.log(`${GREEN}✓ Re-parsed: ${path.basename(filePath)}${RESET}`);

                if (notes.length > 0) {
                    notes.forEach(n => console.log(`  • ${n}`));
                }
                if (!validation.ok) {
                    console.log(`  ${YELLOW}Validation issues:${RESET}`);
                    validation.issues.forEach(i => console.log(`    • ${i}`));
                }
            } else {
                console.log(`${YELLOW}⚠️  Empty parse result for ${path.basename(filePath)} - using original file${RESET}`);
            }
        } catch (err) {
            // Selection may no longer be valid (e.g. code was heavily
            // refactored). Fall back to the original file content.
            console.log(`${YELLOW}⚠️  Could not re-parse ${path.basename(filePath)}: ${err.message}${RESET}`);
            console.log(`${YELLOW}   Using original file content.${RESET}`);
        }
    }

    await generateStruct(existingFiles, 'struct.txt', {
        includeInstructions,
        userDemand,
        outputFormat,
        parsedFiles,
        referenceOnlyFiles,
        deepthinkInstruction,
        deepthinkBudget,
        deepthinkStrategy,
        deepthinkCustomStrategy,
        splitEnabled,
        splitMode,
        splitTokensPerPart,
        splitPartsCount,
    });
}

// ============================================================
//  Token-count estimation based on file size
// ============================================================
async function getFileTokenCount(filePath) {
    try {
        const stats = await fs.stat(filePath);
        return Math.max(1, Math.round(stats.size / 4));
    } catch {
        return 0;
    }
}

// ============================================================
//  Recursively collect all file paths under a directory
// ============================================================
async function collectAllFiles(directory) {
    let entries;

    try {
        entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
        return [];
    }

    const files = [];

    for (const entry of entries) {
        const fullPath = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            const nestedFiles = await collectAllFiles(fullPath);
            files.push(...nestedFiles);
        } else if (entry.isFile()) {
            files.push(fullPath);
        }
    }

    return files;
}

// ============================================================
//  Fast content-based file search
// ============================================================

// Directories that are almost never relevant for code search.
// Skipping them keeps recursive walks extremely fast on real projects.
const SEARCH_SKIP_DIRS = new Set([
    'node_modules',
    '.git',
    '.svn',
    '.hg',
    '__pycache__',
    '.cache',
    '.next',
    '.nuxt',
    '.svelte-kit',
    '.turbo',
    '.parcel-cache',
    'dist',
    'build',
    'coverage',
    '.idea',
    '.vscode',
]);

// Binary file extensions - pre-filtered before any read() syscall.
const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.tiff', '.tif', '.avif',
    '.mp3', '.mp4', '.wav', '.avi', '.mov', '.mkv', '.flv', '.webm', '.ogg', '.m4a', '.opus',
    '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar', '.xz', '.tgz', '.zst',
    '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.class', '.jar', '.war',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.pyc', '.pyo', '.wasm', '.node', '.db', '.sqlite', '.sqlite3', '.mdb',
    '.iso', '.img', '.dmg', '.pkg', '.deb', '.rpm',
]);

function isProbablyBinaryByExtension(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return BINARY_EXTENSIONS.has(ext);
}

// Iterative recursive walk that prunes junk directories.
// Iterative (stack) avoids deep-recursion issues on huge trees.
async function collectSearchableFiles(directory) {
    const results = [];
    const stack = [directory];

    while (stack.length > 0) {
        const dir = stack.pop();
        let entries;

        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);

            if (entry.isDirectory()) {
                if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
                stack.push(fullPath);
            } else if (entry.isFile()) {
                if (isProbablyBinaryByExtension(fullPath)) continue;
                results.push(fullPath);
            }
        }
    }

    return results;
}

// Returns true if the given file contains the search term.
// Performance notes:
//   * stat() first - skip huge files (>16MB) that are almost never source code.
//   * Extension pre-filter for binaries (never even read them).
//   * Read as Buffer, then NUL-byte scan on the first 8KB to catch binary content.
//   * Case-sensitive path uses Buffer.includes() (native, memmem-like, very fast).
//   * Case-insensitive path falls back to a single lowercase string pass.
async function fileContainsTerm(filePath, searchTerm, caseSensitive, termBuffer) {
    let stats;

    try {
        stats = await fs.stat(filePath);
    } catch {
        return false;
    }

    if (stats.size === 0) return false;
    if (stats.size > 16 * 1024 * 1024) return false;

    let buffer;

    try {
        buffer = await fs.readFile(filePath);
    } catch {
        return false;
    }

    // Fast binary content check on the first 8KB (NUL byte = binary).
    const scanLen = Math.min(buffer.length, 8192);
    for (let i = 0; i < scanLen; i++) {
        if (buffer[i] === 0) return false;
    }

    if (caseSensitive) {
        return buffer.includes(termBuffer);
    }

    // Case-insensitive: decode once, lowercase, then match.
    const text = buffer.toString('utf8');
    return text.toLowerCase().includes(searchTerm);
}

// ============================================================
//  Fuzzy string similarity - Dice coefficient over character bigrams.
//  Returns 0..1. Very fast and works well for filename-ish strings.
// ============================================================
function diceCoefficient(a, b) {
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;

    const bigrams = new Map();

    for (let i = 0; i < a.length - 1; i++) {
        const gram = a.substring(i, i + 2);
        bigrams.set(gram, (bigrams.get(gram) || 0) + 1);
    }

    let intersection = 0;

    for (let i = 0; i < b.length - 1; i++) {
        const gram = b.substring(i, i + 2);
        const count = bigrams.get(gram) || 0;
        if (count > 0) {
            bigrams.set(gram, count - 1);
            intersection++;
        }
    }

    return (2 * intersection) / ((a.length - 1) + (b.length - 1));
}

// ============================================================
//  Score a candidate file against the search term.
//
//  Weight hierarchy (highest first):
//    1. Filename (without extension) equals the term     -> strongest
//    2. Filename starts-with / contains the term
//    3. Path contains the term
//    4. Content occurrence count (meaningful but below any name hit)
//    5. Fuzzy filename similarity (typos / partial names)
//
//  Rationale: if the user types "myfilename" and "myfilename.js"
//  exists, it must dominate the ranking. Content hits are only a
//  fallback signal.
// ============================================================
function scoreFileMatch(filePath, term, contentHits = 0) {
    const baseName = path.basename(filePath);
    const baseNoExt = baseName.replace(/\.[^.]+$/, '');
    const termLower = term.toLowerCase();
    const baseLower = baseName.toLowerCase();
    const baseNoExtLower = baseNoExt.toLowerCase();
    const pathLower = filePath.toLowerCase();

    let score = 0;
    let nameMatched = false;

    // --- Filename: the dominant signal ---
    if (baseNoExtLower === termLower) {
        score += 2000;                        // "myfilename" -> myfilename.js
        nameMatched = true;
    } else if (baseLower === termLower) {
        score += 1900;
        nameMatched = true;
    } else if (baseNoExtLower.startsWith(termLower)) {
        score += 1600;                        // myfilename -> myfilename.utils.js
        nameMatched = true;
    } else if (baseNoExtLower.includes(termLower)) {
        score += 1300;                        // myfilename -> app.myfilename.js
        nameMatched = true;
    } else if (baseLower.includes(termLower)) {
        score += 1100;
        nameMatched = true;
    }

    // --- Fuzzy filename similarity (typos / partial matches) ---
    const sim = diceCoefficient(baseNoExtLower, termLower);
    score += Math.round(sim * 400);

    // --- Path containment (directory names) ---
    if (!nameMatched && pathLower.includes(termLower)) {
        score += 500;
    }

    // --- Content hits: meaningful, but always below a name hit ---
    if (contentHits > 0) {
        score += Math.min(900, 550 + contentHits * 10);
    }

    return score;
}

// ============================================================
//  Same as fileContainsTerm but also counts occurrences (capped).
//  The cap prevents giant log-like files from dominating scores.
// ============================================================
async function fileContainsTermWithCount(filePath, searchTerm, caseSensitive, termBuffer) {
    let stats;

    try {
        stats = await fs.stat(filePath);
    } catch {
        return { matched: false, hits: 0 };
    }

    if (stats.size === 0) return { matched: false, hits: 0 };
    if (stats.size > 16 * 1024 * 1024) return { matched: false, hits: 0 };

    let buffer;

    try {
        buffer = await fs.readFile(filePath);
    } catch {
        return { matched: false, hits: 0 };
    }

    const scanLen = Math.min(buffer.length, 8192);
    for (let i = 0; i < scanLen; i++) {
        if (buffer[i] === 0) return { matched: false, hits: 0 };
    }

    let hits = 0;
    const HIT_CAP = 50;

    if (caseSensitive) {
        let idx = 0;
        while (hits < HIT_CAP) {
            idx = buffer.indexOf(termBuffer, idx);
            if (idx === -1) break;
            hits++;
            idx += termBuffer.length;
        }
    } else {
        const text = buffer.toString('utf8').toLowerCase();
        let idx = 0;
        while (hits < HIT_CAP) {
            idx = text.indexOf(searchTerm, idx);
            if (idx === -1) break;
            hits++;
            idx += searchTerm.length;
        }
    }

    return { matched: hits > 0, hits };
}

// ============================================================
//  Prompt stopwords - a rich dictionary of common words that
//  show up in natural-language prompts ("please help me find
//  the login function") but carry very little discriminative
//  signal when searching source code. They receive a LOWER
//  weight so that rare, meaningful words dominate the ranking.
//  Grouped by category for readability.
// ============================================================
const PROMPT_STOPWORDS = new Set([
    // --- articles / determiners ---
    'a', 'an', 'the', 'this', 'that', 'these', 'those',
    'some', 'any', 'all', 'each', 'every', 'either', 'neither',
    'no', 'none', 'both', 'few', 'many', 'much', 'more', 'most',
    'less', 'least', 'several', 'such', 'another', 'other', 'others',

    // --- pronouns ---
    'i', 'me', 'my', 'mine', 'myself',
    'you', 'your', 'yours', 'yourself',
    'he', 'him', 'his', 'himself',
    'she', 'her', 'hers', 'herself',
    'it', 'its', 'itself',
    'we', 'us', 'our', 'ours', 'ourselves',
    'they', 'them', 'their', 'theirs', 'themselves',
    'who', 'whom', 'whose', 'which', 'what', 'whatever', 'whichever',
    'anyone', 'anybody', 'anything', 'anywhere',
    'someone', 'somebody', 'something', 'somewhere',
    'everyone', 'everybody', 'everything', 'everywhere',
    'nobody', 'nothing', 'nowhere',
    'one', 'ones', 'thing', 'things', 'stuff', 'way', 'ways',

    // --- be / have / do / auxiliaries ---
    'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
    'have', 'has', 'had', 'having',
    'do', 'does', 'did', 'doing', 'done',
    'will', 'would', 'shall', 'should',
    'can', 'could', 'may', 'might', 'must', 'ought',
    'let', 'lets', 'dare',

    // --- very common request verbs ---
    'want', 'wants', 'wanted', 'wanting',
    'need', 'needs', 'needed', 'needing',
    'like', 'likes', 'liked', 'liking',
    'get', 'gets', 'got', 'getting', 'gotten',
    'give', 'gives', 'gave', 'given', 'giving',
    'take', 'takes', 'took', 'taken', 'taking',
    'make', 'makes', 'made', 'making',
    'go', 'goes', 'went', 'gone', 'going',
    'come', 'comes', 'came', 'coming',
    'see', 'sees', 'saw', 'seen', 'seeing',
    'look', 'looks', 'looked', 'looking',
    'find', 'finds', 'found', 'finding',
    'search', 'searches', 'searched', 'searching',
    'show', 'shows', 'showed', 'shown', 'showing',
    'tell', 'tells', 'told', 'telling',
    'say', 'says', 'said', 'saying',
    'ask', 'asks', 'asked', 'asking',
    'help', 'helps', 'helped', 'helping',
    'try', 'tries', 'tried', 'trying',
    'use', 'uses', 'used', 'using',
    'put', 'puts', 'putting',
    'set', 'sets', 'setting',
    'keep', 'keeps', 'kept', 'keeping',
    'know', 'knows', 'knew', 'known', 'knowing',
    'think', 'thinks', 'thought', 'thinking',
    'feel', 'feels', 'felt', 'feeling',
    'leave', 'leaves', 'left', 'leaving',
    'call', 'calls', 'called', 'calling',
    'read', 'reads', 'reading',
    'write', 'writes', 'wrote', 'written', 'writing',
    'add', 'adds', 'added', 'adding',
    'remove', 'removes', 'removed', 'removing',
    'change', 'changes', 'changed', 'changing',
    'modify', 'modifies', 'modified', 'modifying',
    'update', 'updates', 'updated', 'updating',
    'create', 'creates', 'created', 'creating',
    'delete', 'deletes', 'deleted', 'deleting',
    'fix', 'fixes', 'fixed', 'fixing',
    'move', 'moves', 'moved', 'moving',
    'start', 'starts', 'started', 'starting',
    'stop', 'stops', 'stopped', 'stopping',
    'run', 'runs', 'ran', 'running',
    'work', 'works', 'worked', 'working',
    'check', 'checks', 'checked', 'checking',
    'explain', 'explains', 'explained', 'explaining',
    'describe', 'describes', 'described', 'describing',
    'implement', 'implements', 'implemented', 'implementing',
    'build', 'builds', 'built', 'building',
    'improve', 'improves', 'improved', 'improving',
    'apply', 'applies', 'applied', 'applying',
    'open', 'opens', 'opened', 'opening',
    'close', 'closes', 'closed', 'closing',
    'handle', 'handles', 'handled', 'handling',
    'return', 'returns', 'returned', 'returning',
    'pass', 'passes', 'passed', 'passing',
    'allow', 'allows', 'allowed', 'allowing',
    'prevent', 'prevents', 'prevented', 'preventing',
    'ensure', 'ensures', 'ensured', 'ensuring',
    'avoid', 'avoids', 'avoided', 'avoiding',
    'require', 'requires', 'required', 'requiring',
    'include', 'includes', 'included', 'including',
    'contain', 'contains', 'contained', 'containing',
    'support', 'supports', 'supported', 'supporting',
    'provide', 'provides', 'provided', 'providing',
    'consider', 'considers', 'considered', 'considering',

    // --- conjunctions / connectors ---
    'and', 'or', 'but', 'nor', 'yet', 'so',
    'if', 'then', 'else', 'otherwise',
    'when', 'whenever', 'while', 'whereas',
    'because', 'since', 'as', 'until', 'unless',
    'although', 'though', 'even', 'however', 'therefore',
    'thus', 'hence', 'meanwhile', 'moreover', 'furthermore',
    'besides', 'instead', 'rather', 'also', 'too', 'either',
    'whether', 'both', 'neither',

    // --- prepositions / particles ---
    'of', 'in', 'on', 'at', 'by', 'with', 'without',
    'from', 'to', 'into', 'onto', 'upon',
    'for', 'about', 'against', 'between', 'among',
    'through', 'during', 'before', 'after', 'above', 'below',
    'over', 'under', 'up', 'down', 'out', 'off', 'away',
    'back', 'forward', 'around', 'near', 'across', 'along',
    'behind', 'beyond', 'within', 'beside',
    'per', 'via', 'versus', 'vs',

    // --- adverbs / quantifiers / hedges ---
    'here', 'there', 'now', 'then', 'today', 'tomorrow', 'yesterday',
    'always', 'never', 'sometimes', 'often', 'rarely', 'usually',
    'again', 'once', 'twice', 'already', 'still', 'just', 'only',
    'very', 'really', 'quite', 'somewhat', 'fairly',
    'pretty', 'enough', 'almost', 'nearly',
    'exactly', 'precisely', 'approximately', 'roughly',
    'probably', 'possibly', 'perhaps', 'maybe', 'definitely',
    'certainly', 'surely', 'clearly', 'obviously', 'apparently',
    'actually', 'basically', 'essentially', 'simply', 'literally',
    'honestly', 'frankly', 'personally', 'generally', 'typically',
    'normally', 'commonly', 'seldom',

    // --- greetings / politeness ---
    'hi', 'hello', 'hey', 'yo', 'sup', 'greetings',
    'please', 'kindly', 'thanks', 'thank', 'thankyou',
    'sorry', 'excuse', 'pardon', 'welcome',
    'yes', 'yeah', 'yep', 'yup', 'nope', 'nah',
    'ok', 'okay', 'sure', 'fine', 'alright', 'cool', 'great',

    // --- vague / context words ---
    'code', 'file', 'files', 'line', 'lines', 'part', 'parts',
    'piece', 'pieces', 'section', 'sections', 'area', 'areas',
    'place', 'places', 'point', 'points', 'spot', 'spots',
    'kind', 'kinds', 'type', 'types', 'sort', 'sorts',
    'case', 'cases', 'example', 'examples', 'instance', 'instances',
    'bit', 'bits', 'little', 'small', 'big', 'large', 'huge', 'tiny',
    'new', 'old', 'same', 'different', 'similar', 'various',
    'first', 'second', 'third', 'last', 'next', 'previous',
    'two', 'three', 'four', 'five',
    'main', 'primary', 'secondary', 'final', 'initial',
    'current', 'existing', 'original', 'actual', 'real', 'true',
    'good', 'bad', 'better', 'best', 'worse', 'worst',
    'easy', 'hard', 'simple', 'complex', 'quick', 'fast', 'slow',

    // --- meta / AI-assistant phrases ---
    'ai', 'assistant', 'model', 'bot', 'chat', 'prompt',
    'request', 'task', 'job', 'question', 'answer', 'response',
]);

// Split a natural-language query into lowercase word tokens.
// Keeps only tokens with 2+ chars (drops stray single letters).
function tokenizeSearchTerm(term) {
    if (!term) return [];
    const matches = String(term).toLowerCase().match(/[a-z0-9_$]+/g);
    return matches ? matches.filter(t => t.length >= 2) : [];
}

// Weight a single token: stopwords -> low, long unique -> high.
// Deliberately subtle so nothing is ever fully silenced.
function wordWeight(token) {
    if (PROMPT_STOPWORDS.has(token)) return 0.2;
    if (token.length <= 3) return 0.55;
    if (token.length <= 5) return 0.8;
    if (token.length <= 8) return 1.0;
    return 1.15;
}

// Read a file once and return its lowercase text (or null on
// binary / too-large / unreadable). Same guards as
// fileContainsTermWithCount (16MB cap, NUL-byte binary scan).
async function readSearchableFileText(filePath) {
    let stats;
    try { stats = await fs.stat(filePath); } catch { return null; }
    if (stats.size === 0) return null;
    if (stats.size > 16 * 1024 * 1024) return null;

    let buffer;
    try { buffer = await fs.readFile(filePath); } catch { return null; }

    const scanLen = Math.min(buffer.length, 8192);
    for (let i = 0; i < scanLen; i++) {
        if (buffer[i] === 0) return null;
    }

    return buffer.toString('utf8').toLowerCase();
}

// Prompt-style scored search. Sums per-token scores weighted by
// token rarity. Files that match several UNIQUE words get a bonus;
// files that only match stopwords are damped so noise stays low.
async function searchFilesForPromptScored(filePaths, tokens, concurrency = 32) {
    const results = [];
    if (filePaths.length === 0) return results;

    const tokenInfos = tokens.map(t => ({
        token: t,
        weight: wordWeight(t),
        isUnique: !PROMPT_STOPWORDS.has(t),
    }));

    const uniqueCount = tokenInfos.filter(t => t.isUnique).length;
    if (uniqueCount === 0) return results;  // nothing meaningful to search for

    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const i = nextIndex++;
            if (i >= filePaths.length) return;
            const filePath = filePaths[i];

            try {
                const textLower = await readSearchableFileText(filePath);
                if (textLower === null) continue;

                const baseName = path.basename(filePath);
                const baseNoExt = baseName.replace(/\.[^.]+$/, '');
                const baseLower = baseNoExt.toLowerCase();
                const pathLower = filePath.toLowerCase();

                let weightedScore = 0;
                let totalHits = 0;
                let uniqueMatched = 0;
                let commonMatched = 0;

                for (const info of tokenInfos) {
                    const HIT_CAP = 50;
                    let hits = 0;
                    let idx = 0;
                    while (hits < HIT_CAP) {
                        idx = textLower.indexOf(info.token, idx);
                        if (idx === -1) break;
                        hits++;
                        idx += info.token.length;
                    }

                    let nameScore = 0;
                    if (baseLower === info.token) nameScore = 2000;
                    else if (baseLower.startsWith(info.token)) nameScore = 1600;
                    else if (baseLower.includes(info.token)) nameScore = 1300;
                    else if (pathLower.includes(info.token)) nameScore = 500;

                    if (hits > 0 || nameScore > 0) {
                        if (info.isUnique) uniqueMatched++;
                        else commonMatched++;
                    }

                    const hitsComponent = hits > 0 ? Math.min(700, 200 + hits * 15) : 0;
                    weightedScore += (nameScore + hitsComponent) * info.weight;
                    totalHits += hits;
                }

                // Bonus when multiple UNIQUE tokens all hit - the
                // strongest indicator of relevance for a prompt search.
                if (uniqueMatched >= 2) weightedScore += uniqueMatched * uniqueMatched * 80;
                if (uniqueMatched >= 4) weightedScore += 200;

                // Damp files that only matched stopwords (pure noise).
                if (uniqueMatched === 0 && commonMatched > 0) {
                    weightedScore *= 0.35;
                }

                const finalScore = Math.round(weightedScore);

                if (finalScore >= 200) {
                    results.push({
                        path: filePath,
                        score: finalScore,
                        hits: totalHits,
                        contentMatched: totalHits > 0,
                    });
                }
            } catch {
                // Ignore per-file errors so one bad file doesn't abort the search.
            }
        }
    };

    const workerCount = Math.min(concurrency, filePaths.length);
    const workers = new Array(workerCount);
    for (let i = 0; i < workerCount; i++) workers[i] = worker();
    await Promise.all(workers);

    results.sort((a, b) => b.score - a.score);
    return results;
}

// ============================================================
//  Scored parallel search.
//
//  Two paths:
//    * Single-token query -> original exact-match behaviour
//      (filename dominant, content hit secondary, fuzzy bonus).
//    * Multi-word prompt  -> token-weighted prompt search:
//      unique words score more, common prompt stopwords score
//      much less. See searchFilesForPromptScored().
//
//  Returns an array of { path, score, hits, contentMatched }
//  sorted by score descending. Files that only match by fuzzy
//  filename similarity are still included so the temperature
//  slider in the results view has candidates to reveal at
//  higher values.
// ============================================================
async function searchFilesForTermScored(filePaths, searchTerm, caseSensitive, concurrency = 32) {
    const results = [];

    if (filePaths.length === 0) return results;

    // Detect prompt-style query (2+ word tokens). If so, use the
    // token-weighted prompt scorer. Single-token queries keep the
    // original exact-match behaviour completely untouched.
    const promptTokens = tokenizeSearchTerm(searchTerm);
    if (promptTokens.length >= 2) {
        return searchFilesForPromptScored(filePaths, promptTokens, concurrency);
    }

    const termBuffer = Buffer.from(searchTerm, 'utf8');
    const normalizedTerm = caseSensitive ? searchTerm : searchTerm.toLowerCase();

    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const i = nextIndex++;
            if (i >= filePaths.length) return;

            const filePath = filePaths[i];

            try {
                const { matched, hits } = await fileContainsTermWithCount(
                    filePath,
                    normalizedTerm,
                    caseSensitive,
                    termBuffer
                );

                const score = scoreFileMatch(filePath, searchTerm, hits);

                // Keep files that either matched in content OR have a
                // meaningful fuzzy/similarity score in the filename.
                if (matched || score >= 300) {
                    results.push({
                        path: filePath,
                        score,
                        hits,
                        contentMatched: matched,
                    });
                }
            } catch {
                // Ignore per-file errors so one bad file doesn't abort the search.
            }
        }
    };

    const workerCount = Math.min(concurrency, filePaths.length);
    const workers = new Array(workerCount);

    for (let i = 0; i < workerCount; i++) {
        workers[i] = worker();
    }

    await Promise.all(workers);

    // Highest score first.
    results.sort((a, b) => b.score - a.score);

    return results;
}

// ============================================================
//  ADDITIONAL LAYER: .gitignore-aware filename-match penalty.
//
//  This is a POST-SCORING pass. It runs AFTER every existing
//  scoring layer (filename / path / content / fuzzy / prompt
//  token weighting) and NEVER modifies their logic. Those layers
//  stay exactly as they were.
//
//  Its only job:
//    When a candidate's FILENAME (basename) matches the search
//    term AND that same filename also matches a pattern coming
//    from the applicable .gitignore file, REDUCE the score.
//
//  Guarantees that keep the current 100%-working behaviour safe:
//    * Content-only matches are NEVER penalised.
//    * Files whose name has nothing to do with the search term
//      are NEVER penalised (only true FILENAME MATCH cases are).
//    * If there is no .gitignore, or it cannot be read, the
//      whole layer is a no-op and results are returned untouched.
//    * The penalty is moderate so the temperature slider in the
//      find-results view can still reveal these files by raising
//      the temperature (nothing is ever truly dropped here).
// ============================================================
const GITIGNORE_FILENAME_PENALTY_MULTIPLIER = 0.3;
const GITIGNORE_FILENAME_PENALTY_FLAT = 300;

// Parse a single .gitignore line into a structured matcher.
// Returns null for comments, blanks, and patterns that cannot
// apply to a bare basename (i.e. patterns containing an inner
// slash - those are anchored to a specific path).
function parseGitignoreLine(line) {
    let p = line.trim();
    if (!p || p.startsWith('#')) return null;

    let negated = false;
    if (p.startsWith('!')) {
        negated = true;
        p = p.slice(1);
    }

    // Directory-only marker is irrelevant for basename matching -
    // strip it and continue.
    if (p.endsWith('/')) p = p.slice(0, -1);

    // Leading slash anchors to the .gitignore location. After
    // stripping it we still only match the basename (per request).
    if (p.startsWith('/')) p = p.slice(1);

    // Patterns with an inner slash are path-anchored - they do not
    // participate in the "filename match" penalty. Skip them.
    if (p.includes('/')) return null;

    // Glob -> RegExp. Support * and ? only (covers ~99% of real
    // .gitignore filename patterns like *.log, .env, *.tmp).
    let re = '';
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '*') {
            re += '[^/]*';
        } else if (c === '?') {
            re += '[^/]';
        } else if ('\\^$.|+()[]{}'.includes(c)) {
            re += '\\' + c;
        } else {
            re += c;
        }
    }

    let regex;
    try {
        regex = new RegExp('^' + re + '$');
    } catch {
        return null;
    }

    return { regex, negated };
}

// Read the top-level .gitignore from the given root directory.
// Returns an array of parsed patterns (may be empty). Never throws.
async function loadRootGitignorePatterns(rootDir) {
    let content;
    try {
        content = await fs.readFile(path.join(rootDir, '.gitignore'), 'utf8');
    } catch {
        return [];
    }

    const patterns = [];
    for (const line of content.split(/\r?\n/)) {
        const parsed = parseGitignoreLine(line);
        if (parsed) patterns.push(parsed);
    }
    return patterns;
}

// Does a bare filename match any of the parsed gitignore patterns?
// Follows standard gitignore semantics: LAST matching pattern wins,
// and a "!" pattern can un-ignore a previously matched name.
function basenameMatchesGitignorePatterns(baseName, patterns) {
    let matched = false;
    for (const pat of patterns) {
        if (pat.regex.test(baseName)) {
            matched = !pat.negated;
        }
    }
    return matched;
}

// Apply the gitignore filename penalty IN PLACE and re-sort.
//
// A candidate is penalised ONLY when BOTH are true:
//   (a) at least one search token appears in the basename
//       (this is what makes it a true "FILENAME MATCH" case -
//       content-only hits are left completely alone), AND
//   (b) that basename matches an applicable .gitignore pattern.
//
// The entry stays in the results array; only its score is
// reduced, so the temperature slider can still reveal it.
function applyGitignoreFilenamePenalty(results, patterns, searchTerm) {
    if (!patterns || patterns.length === 0) return results;

    const tokens = tokenizeSearchTerm(searchTerm);
    if (tokens.length === 0) return results;

    for (const r of results) {
        const baseName = path.basename(r.path);
        const baseLower = baseName.toLowerCase();

        // (a) Filename itself matched the search term.
        const termInName = tokens.some(t => baseLower.includes(t));
        if (!termInName) continue;

        // (b) Filename is gitignored.
        if (!basenameMatchesGitignorePatterns(baseName, patterns)) continue;

        r.score = Math.max(
            0,
            Math.round(r.score * GITIGNORE_FILENAME_PENALTY_MULTIPLIER) - GITIGNORE_FILENAME_PENALTY_FLAT
        );
        r.gitignored = true;
    }

    results.sort((a, b) => b.score - a.score);
    return results;
}

// ============================================================
//  Temperature -> minimum-score threshold.
//
//  Behaves like a volume knob for similarity:
//    0  = only strong filename matches
//    ~5 = balanced (default) - includes content hits
//    10 = everything, including weak fuzzy hits
// ============================================================
function temperatureToThreshold(temp, maxTemp = 10) {
    const t = Math.max(0, Math.min(maxTemp, temp)) / maxTemp;
    // Ease-out curve: strict at 0, smooth slope, fully open at max.
    return Math.round(1800 * Math.pow(1 - t, 2.2));
}

// Parallel worker-pool search across the given file paths.
// concurrency ~= number of in-flight reads. 32 is a sweet spot for local SSDs:
// high enough to saturate I/O, low enough to avoid EMFILE / thrashing.
async function searchFilesForTerm(filePaths, searchTerm, caseSensitive, concurrency = 32) {
    const matches = [];

    if (filePaths.length === 0) return matches;

    const termBuffer = Buffer.from(searchTerm, 'utf8');
    const normalizedTerm = caseSensitive ? searchTerm : searchTerm.toLowerCase();

    let nextIndex = 0;

    const worker = async () => {
        while (true) {
            const i = nextIndex++;
            if (i >= filePaths.length) return;

            const filePath = filePaths[i];

            try {
                const found = await fileContainsTerm(filePath, normalizedTerm, caseSensitive, termBuffer);
                if (found) matches.push(filePath);
            } catch {
                // Ignore per-file errors so one bad file doesn't abort the search.
            }
        }
    };

    const workerCount = Math.min(concurrency, filePaths.length);
    const workers = new Array(workerCount);

    for (let i = 0; i < workerCount; i++) {
        workers[i] = worker();
    }

    await Promise.all(workers);

    return matches;
}

// ============================================================
//  Run CodeParser CLI menu for a specific file
//  Returns the selection made by the user
// ============================================================
async function runParserMenu(filePath) {
    console.log(`\n${YELLOW}Loading CodeParser for: ${path.basename(filePath)}${RESET}\n`);
    
    try {
        // Parse the file
        CodeParser.parse(filePath);
        const summary = CodeParser.getSummary();
        
        // Create readline for quick menu
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
            terminal: true
        });
        
        const ask = (question) => new Promise(res => rl.question(question, res));
        
        console.log(`${BOLD}─── CODE PARSER QUICK MENU ───${RESET}`);
        console.log(`File: ${path.basename(filePath)}`);
        console.log(`Stats: ${summary.totalLines} lines | ${summary.containers} containers | ${summary.functions} functions | ${summary.totalMembers} members
`);
        
        console.log(`Quick options:`);
        console.log(`  1. Include ALL containers (classes/interfaces/enums)`);
        console.log(`  2. Include ALL functions`);
        console.log(`  3. Include ALL variables`);
        console.log(`  4. Include ALL imports`);
        console.log(`  5. Custom selection (full CodeParser menu)`);
        console.log(`  6. Skip parsing (use original file)`);
        
        const choice = await ask(`\nChoose option (1-6): `);
        
        let finalSelection = Selection.empty();
        
        if (choice.trim() === '5') {
            // For full menu, close quick menu readline first
            rl.close();
            
            console.log(`\n${YELLOW}Launching full CodeParser menu...${RESET}\n`);
            
            // Create new readline for full menu
            const fullRl = readline.createInterface({
                input: process.stdin,
                output: process.stdout,
                terminal: true
            });
            
            const menu = new CLIMenu({ 
                rl: fullRl,
                integrationMode: true
            });
            
            const completionPromise = menu.waitForCompletion();
            menu.start(filePath).catch(() => {});
            finalSelection = await completionPromise;
            
            // Close full menu readline
            fullRl.close();
            
        } else if (choice.trim() === '6' || choice.trim() === '') {
            console.log(`\nSkipping parser - using original file.`);
            rl.close();
            return null;
        } else {
            // Quick options
            switch (choice.trim()) {
                case '1':
                    CodeParser.getContainers().forEach(c => {
                        finalSelection.containers[c.name] = { members: null };
                    });
                    break;
                case '2':
                    finalSelection.functions = CodeParser.getFunctions().map(f => f.name);
                    break;
                case '3':
                    finalSelection.includeVariables = true;
                    break;
                case '4':
                    finalSelection.includeImports = true;
                    break;
                default:
                    console.log(`\nInvalid option - skipping parser.`);
                    rl.close();
                    return null;
            }
            rl.close();
        }
        
        // Generate filtered content
        const filtered = CodeParser.generateFiltered(finalSelection);
        const report = CodeParser.getLastReport();
        
        if (filtered && filtered.trim()) {
            console.log(`\n${GREEN}✓ Parsed! Generated ${filtered.split('\n').length} lines (from ${summary.totalLines} original)${RESET}`);
            if (report.notes.length) {
                console.log(`\n${YELLOW}Notes:${RESET}`);
                report.notes.forEach(n => console.log(`  • ${n}`));
            }
            if (!report.validation.ok) {
                console.log(`\n${RED}⚠️  WARNING: Validation issues detected!${RESET}`);
                report.validation.issues.forEach(i => console.log(`  • ${i}`));
            }
        } else {
            console.log(`\n${YELLOW}Empty output generated - using original file.${RESET}`);
            return null;
        }
        
        return {
            selection: finalSelection,
            content: filtered,
            stats: summary,
            notes: report.notes,
            validation: report.validation
        };
    } catch (err) {
        console.error(`\n${RED}Error in CodeParser: ${err.message}${RESET}`);
        console.log(`Using original file.`);
        return null;
    }
}

// ============================================================
//  Interactive file/directory navigation & selection
// ============================================================
async function isGitRepo(dir) {
    try {
        await fs.stat(path.join(dir, '.git'));
        return true;
    } catch {
        return false;
    }
}

async function findGitReposRecursive(dir, depth, maxDepth, found) {
    if (depth > maxDepth) return;
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name === '.git') continue;
        if (SEARCH_SKIP_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        if (await isGitRepo(fullPath)) found.add(fullPath);
        await findGitReposRecursive(fullPath, depth + 1, maxDepth, found);
    }
}

async function findGitRepos(startDir) {
    const found = new Set();
    const resolved = path.resolve(startDir);
    let dir = resolved;
    for (let i = 0; i < 8; i++) {
        if (await isGitRepo(dir)) found.add(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    await findGitReposRecursive(resolved, 0, 3, found);
    return Array.from(found).sort();
}

async function execGit(args, opts = {}) {
    const { stdout, stderr } = await execFileAsync('git', args, {
        maxBuffer: 100 * 1024 * 1024,
        ...opts,
    });
    return { stdout, stderr };
}

async function getGitBranches(repoPath) {
    const format = '%(refname:short)|%(committerdate:iso-strict)|%(HEAD)';
    const { stdout } = await execGit(['-C', repoPath, 'branch', '-a', '--format=' + format]);
    const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
    const branches = [];
    const seen = new Set();
    for (const line of lines) {
        const parts = line.split('|');
        const name = parts[0];
        const dateStr = parts[1];
        const head = parts[2];
        if (!name) continue;
        if (name.indexOf(' -> ') !== -1) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        branches.push({ name, date: dateStr || '', isCurrent: head === '*' });
    }
    branches.sort((a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
    return branches;
}

async function getGitCommits(repoPath, branch, limit = 1000) {
    const format = '%H|%an|%ae|%at|%s';
    const { stdout } = await execGit([
        '-C', repoPath, 'log', branch,
        '--max-count=' + limit,
        '--format=' + format,
    ]);
    const lines = stdout.split('\n').filter(Boolean);
    return lines.map(line => {
        const p = line.split('|');
        return {
            hash: p[0] || '',
            author: p[1] || '',
            email: p[2] || '',
            timestamp: parseInt(p[3], 10) || 0,
            subject: p[4] || '',
        };
    });
}

async function getGitTags(repoPath) {
    try {
        const { stdout } = await execGit([
            '-C', repoPath, 'tag', '--sort=-creatordate',
        ]);
        return stdout.split('\n').map(l => l.trim()).filter(Boolean);
    } catch {
        return [];
    }
}

async function getGitCommitsBetween(repoPath, startRef, endRef) {
    const format = '%H|%an|%ae|%at|%s';
    const { stdout } = await execGit([
        '-C', repoPath, 'log',
        startRef + '..' + endRef,
        '--format=' + format,
    ]);
    const lines = stdout.split('\n').filter(Boolean);
    return lines.map(line => {
        const p = line.split('|');
        return {
            hash: p[0] || '',
            author: p[1] || '',
            email: p[2] || '',
            timestamp: parseInt(p[3], 10) || 0,
            subject: p[4] || '',
        };
    });
}

function parseCommitLine(line) {
    const p = line.split('|');
    return {
        hash: p[0] || '',
        author: p[1] || '',
        email: p[2] || '',
        timestamp: parseInt(p[3], 10) || 0,
        subject: p[4] || '',
    };
}

async function fetchFilteredCommits(repoPath, branchName, activeRange, activeFile) {
    const format = '%H|%an|%ae|%at|%s';
    const baseArgs = ['-C', repoPath, 'log'];
    if (activeRange) {
        baseArgs.push(activeRange.startTag + '..' + activeRange.endTag);
    } else {
        baseArgs.push(branchName);
    }
    baseArgs.push('--format=' + format);

    const pathFilter = activeFile ? activeFile.path : null;
    if (pathFilter) baseArgs.push('--', pathFilter);

    if (!activeFile) {
        const { stdout } = await execGit(baseArgs);
        return stdout.split('\n').filter(Boolean).map(parseCommitLine);
    }

    const mode = activeFile.mode === 'oldest' ? 'oldest' : 'recent';
    const useAll = !!activeFile.useAll;
    const limit = Number.isFinite(activeFile.customLimit) && activeFile.customLimit > 0
        ? activeFile.customLimit
        : 10;

    const makeArgs = (extra) => {
        const sepIdx = baseArgs.indexOf('--');
        const a = baseArgs.slice(0, sepIdx);
        if (extra && extra.length) a.push(...extra);
        a.push('--', pathFilter);
        return a;
    };

    if (useAll) {
        const { stdout } = await execGit(makeArgs([]));
        const list = stdout.split('\n').filter(Boolean).map(parseCommitLine);
        return mode === 'oldest' ? list.reverse() : list;
    }

    if (mode === 'recent') {
        const { stdout } = await execGit(makeArgs(['--max-count=' + limit]));
        return stdout.split('\n').filter(Boolean).map(parseCommitLine);
    }

    const countArgs = ['-C', repoPath, 'rev-list', '--count'];
    if (activeRange) {
        countArgs.push(activeRange.startTag + '..' + activeRange.endTag);
    } else {
        countArgs.push(branchName);
    }
    countArgs.push('--', pathFilter);
    const { stdout: countOut } = await execGit(countArgs);
    const total = parseInt(countOut.trim(), 10) || 0;
    if (total === 0) return [];

    const effLimit = Math.min(limit, total);
    const skip = total - effLimit;
    const extras = [];
    if (skip > 0) extras.push('--skip=' + skip);
    extras.push('--max-count=' + effLimit);
    const { stdout } = await execGit(makeArgs(extras));
    return stdout.split('\n').filter(Boolean).map(parseCommitLine).reverse();
}

async function generateMinimalCommitDiff(repoPath, commitHashes) {
    if (!commitHashes || commitHashes.length === 0) return '';
    const oldestFirst = commitHashes.slice().reverse();
    const oldest = oldestFirst[0];
    const newest = oldestFirst[oldestFirst.length - 1];
    try {
        const { stdout } = await execGit([
            '-C', repoPath, 'diff', '--unified=0', '--no-color',
            oldest + '^', newest,
        ]);
        if (stdout && stdout.trim()) return stdout;
    } catch {
        // fall through
    }
    const chunks = [];
    for (const hash of oldestFirst) {
        try {
            const { stdout } = await execGit([
                '-C', repoPath, 'show', '--format=', '--unified=0', '--no-color', hash,
            ]);
            if (stdout && stdout.trim()) chunks.push(stdout);
        } catch {
            // skip
        }
    }
    return chunks.join('\n');
}

async function isStructGeneratedTmpFile(filePath) {
    const base = path.basename(filePath);
    if (base === 'struct_last.json') return true;
    if (/^struct_commits_\d+\.diff$/.test(base)) return true;
    if (/^struct_/.test(base)) return true;
    if (base.endsWith('.json') || !path.extname(base)) {
        try {
            const content = await fs.readFile(filePath, 'utf8');
            const parsed = JSON.parse(content);
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.files)) return true;
        } catch {
            // not ours
        }
    }
    return false;
}

async function listStructGeneratedTmpFiles() {
    const tmpDir = os.tmpdir();
    let entries;
    try {
        entries = await fs.readdir(tmpDir, { withFileTypes: true });
    } catch {
        return [];
    }
    const results = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(tmpDir, entry.name);
        if (!await isStructGeneratedTmpFile(fullPath)) continue;
        let stats;
        try {
            stats = await fs.stat(fullPath);
        } catch {
            continue;
        }
        results.push({ path: fullPath, name: entry.name, size: stats.size, mtime: stats.mtimeMs });
    }
    results.sort((a, b) => b.mtime - a.mtime);
    return results;
}

async function interactiveMode(initialState = null) {
    const originalRawMode = process.stdin.isRaw;

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    let currentDirectory = process.cwd();
    let entries = await readDirectory(currentDirectory);
    let cursorIndex = 0;
    let scrollOffset = 0;

    const selectedFiles = new Set();
    const selectedTokenCounts = new Map();
    const parsedFiles = new Map();
    const referenceOnlyFiles = new Set();  // NEW: set for reference-only files
    let totalTokens = 0;

    let pendingWizardResume = null;
    let pendingPromptResume = null;

    // The last USER REQUEST text typed via the P flow. Persists
    // across P invocations within this interactive session so that
    // cancelling (Ctrl+C) and re-opening the prompt editor shows the
    // same content again, even if it was never saved/generated.
    let lastPromptText = '';

    let flowIncludeInstructions = true;
    let flowOutputFormat = 'tagged';
    let flowDeepthinkInstruction = false;
    let flowDeepthinkBudget = 4000;
    let flowDeepthinkStrategy = 'auto';
    let flowDeepthinkCustomStrategy = '';
    let flowSplitEnabled = !!structDefaultSplit;
    let flowSplitMode = structDefaultSplit ? structDefaultSplit.splitMode : 'tokens';
    let flowSplitTokensPerPart = structDefaultSplit ? structDefaultSplit.splitTokensPerPart : 27000;
    let flowSplitPartsCount = structDefaultSplit ? structDefaultSplit.splitPartsCount : 5;
    let flowSaveName = '';

    // Recent generations history (loaded from disk). Shown in the
    // browser, the customize wizard and the L flow view so previous
    // generations can be inspected and re-loaded.
    let recentGenerationsCache = await loadRecentGenerations();

    // ============================================================
    //  REAL-TIME IN-PROGRESS SAVE
    //
    //  Called from every render path (browser, wizard, flow view)
    //  to persist the current session state to a global JSON file
    //  in the system temp dir. `node Struct.js -r` reads it and
    //  returns to the exact same point.
    //
    //  Saves are serialized through a promise chain so concurrent
    //  writes to the same file never race.
    // ============================================================
    let inProgressChain = Promise.resolve();
    function persistInProgress(state) {
        inProgressChain = inProgressChain.then(async () => {
            try { await saveInProgressState(state); } catch { /* ignore */ }
        });
        return inProgressChain;
    }

    function snapshotBaseState() {
        const parsedState = {};
        for (const [filePath, info] of parsedFiles.entries()) {
            parsedState[filePath] = { selection: info.selection || null };
        }
        return {
            version: 1,
            files: [...selectedFiles],
            parsed: parsedState,
            referenceOnly: [...referenceOnlyFiles],
        };
    }

    function buildBrowserState() {
        return {
            ...snapshotBaseState(),
            includeInstructions: true,
            userDemand: lastPromptText || '',
            outputFormat: 'tagged',
            deepthinkInstruction: false,
            deepthinkBudget: 4000,
            deepthinkStrategy: 'auto',
            deepthinkCustomStrategy: '',
            splitEnabled: false,
            splitMode: 'tokens',
            splitTokensPerPart: 27000,
            splitPartsCount: 5,
            context: 'browser',
        };
    }

    function getMaxEntries() {
        const terminalRows = process.stdout.rows || 24;
        let extraLines = parsedFiles.size > 0 ? 7 : 6;
        if (recentGenerationsCache.length > 0) extraLines += 1;
        return Math.max(1, terminalRows - extraLines);
    }

    function adjustScrollOffset() {
        const maxEntries = getMaxEntries();

        if (cursorIndex < scrollOffset) {
            scrollOffset = cursorIndex;
        }

        if (cursorIndex >= scrollOffset + maxEntries) {
            scrollOffset = cursorIndex - maxEntries + 1;
        }

        const maxScrollOffset = Math.max(0, entries.length - maxEntries);
        if (scrollOffset > maxScrollOffset) {
            scrollOffset = maxScrollOffset;
        }

        if (scrollOffset < 0) {
            scrollOffset = 0;
        }
    }

    async function selectFile(filePath) {
        if (selectedFiles.has(filePath)) return;

        const tokenCount = await getFileTokenCount(filePath);

        selectedFiles.add(filePath);
        selectedTokenCounts.set(filePath, tokenCount);
        totalTokens += tokenCount;
    }

    function deselectFile(filePath) {
        if (!selectedFiles.has(filePath)) return;

        const tokenCount = selectedTokenCounts.get(filePath) || 0;

        selectedFiles.delete(filePath);
        selectedTokenCounts.delete(filePath);
        totalTokens -= tokenCount;
        
        parsedFiles.delete(filePath);
        referenceOnlyFiles.delete(filePath);  // remove from reference set if deselected
    }

    async function toggleFile(filePath) {
        if (selectedFiles.has(filePath)) {
            deselectFile(filePath);
        } else {
            await selectFile(filePath);
        }
    }

    async function toggleAllInCurrentDirectory() {
        const filePaths = entries
            .filter(entry => entry.isFile())
            .map(entry => path.join(currentDirectory, entry.name));

        const allSelected = filePaths.length > 0 && filePaths.every(filePath => selectedFiles.has(filePath));

        if (allSelected) {
            for (const filePath of filePaths) {
                deselectFile(filePath);
            }
        } else {
            for (const filePath of filePaths) {
                if (!selectedFiles.has(filePath)) {
                    await selectFile(filePath);
                }
            }
        }
    }

    async function toggleAllRecursivelyFromCurrentDirectory() {
        const filePaths = await collectAllFiles(currentDirectory);

        const allSelected = filePaths.length > 0 && filePaths.every(filePath => selectedFiles.has(filePath));

        if (allSelected) {
            for (const filePath of filePaths) {
                deselectFile(filePath);
            }
        } else {
            for (const filePath of filePaths) {
                if (!selectedFiles.has(filePath)) {
                    await selectFile(filePath);
                }
            }
        }
    }

    // ============================================================
    //  Load a recent generation into the CURRENT session.
    //
    //  - Selects the SAME files (those that still exist on disk).
    //  - Re-parses files that had a saved parser selection against
    //    the UPDATED file content (old content is NEVER reused).
    //  - Reports parser CONFLICTS (validation issues, empty parses
    //    or re-parse errors) as warnings.
    //  - Re-applies reference-only marks.
    // ============================================================
    async function applyRecentGeneration(record) {
        for (const f of [...selectedFiles]) {
            deselectFile(f);
        }

        const missing = [];
        for (const f of record.files || []) {
            try {
                await fs.access(f);
                await selectFile(f);
            } catch {
                missing.push(f);
            }
        }

        const conflicts = [];
        if (record.parsed && typeof record.parsed === 'object') {
            for (const [f, info] of Object.entries(record.parsed)) {
                if (!selectedFiles.has(f)) continue;
                if (!info || !info.selection) continue;
                try {
                    CodeParser.parse(f);
                    const summary = CodeParser.getSummary();
                    const filtered = CodeParser.generateFiltered(info.selection);
                    const report = CodeParser.getLastReport();
                    const validation = report.validation || { ok: true, issues: [] };
                    const originalContent = await fs.readFile(f, 'utf8');
                    if (filtered && filtered.trim()) {
                        parsedFiles.set(f, {
                            parsedContent: filtered,
                            originalSize: originalContent.length,
                            parsedSize: filtered.length,
                            stats: summary,
                            notes: report.notes || [],
                            validation,
                            selection: info.selection,
                        });
                        const parsedTokenCount = Math.max(1, Math.round(filtered.length / 4));
                        const previousTokenCount = selectedTokenCounts.get(f) || 0;
                        selectedTokenCounts.set(f, parsedTokenCount);
                        totalTokens += (parsedTokenCount - previousTokenCount);
                        if (!validation.ok) {
                            conflicts.push({ file: f, issues: validation.issues });
                        }
                    } else {
                        conflicts.push({ file: f, issues: ['Empty parse result - using original file content.'] });
                    }
                } catch (err) {
                    conflicts.push({ file: f, issues: ['Could not re-parse: ' + err.message] });
                }
            }
        }

        for (const f of record.referenceOnly || []) {
            if (selectedFiles.has(f)) referenceOnlyFiles.add(f);
        }

        return { missing, conflicts };
    }

    const render = () => {
        // Persist the current browser state so `node Struct.js -r`
        // can return to this exact file selection next run.
        persistInProgress(buildBrowserState());

        clearScreen();

        const maxEntries = getMaxEntries();
        adjustScrollOffset();

        const visibleEntries = entries.slice(scrollOffset, scrollOffset + maxEntries);
        const totalEntries = entries.length;
        const hasPagination = totalEntries > maxEntries;

        console.log(`${BOLD}${BLUE}Current directory:${RESET} ${YELLOW}${currentDirectory}${RESET}`);
        console.log(`${BOLD}Selected: ${selectedFiles.size} file(s) | Tokens: ${formatNumber(totalTokens)}${RESET}`);
        
        if (parsedFiles.size > 0) {
            console.log(`${RED}${BOLD}⚠️  ${parsedFiles.size} file(s) will be PARSED (filtered)${RESET}`);
        }
        
        if (referenceOnlyFiles.size > 0) {
            console.log(`${MAGENTA}${BOLD}ℹ️  ${referenceOnlyFiles.size} file(s) marked reference-only${RESET}`);
        }
        
        console.log('─'.repeat(process.stdout.columns || 80));
        if (recentGenerationsCache.length > 0) {
            const latest = recentGenerationsCache[0];
            console.log(`${MAGENTA}${BOLD}⏱  Recent generations: ${recentGenerationsCache.length} (latest ${formatRelativeTime(latest.savedAt)}) - press H to load${RESET}`);
        }
        console.log(`${BOLD}Navigation:${RESET} ↑/↓ move, PgUp/PgDn page, Enter open/select, Space toggle, a current, A recursive, I with imports, l list, f find, s commits, t tmp, H recent, G gen, C customize, P gen+request, b back, q quit`);
        console.log('─'.repeat(process.stdout.columns || 80));

        visibleEntries.forEach((entry, index) => {
            const actualIndex = scrollOffset + index;
            const fullPath = path.join(currentDirectory, entry.name);
            let prefix = ' ';

            if (entry.isDirectory()) {
                prefix = `${BLUE}[DIR]${RESET} `;
            } else if (selectedFiles.has(fullPath)) {
                if (parsedFiles.has(fullPath)) {
                    prefix = `${MAGENTA}[🔍]${RESET} `;
                } else if (referenceOnlyFiles.has(fullPath)) {
                    prefix = `${YELLOW}[ℹ️]${RESET} `;
                } else {
                    prefix = `${GREEN}[✔]${RESET} `;
                }
            } else {
                prefix = '[ ] ';
            }

            const line = `${prefix} ${entry.name}${entry.isDirectory() ? '/' : ''}`;

            if (actualIndex === cursorIndex) {
                console.log(`${REVERSE}${line}${RESET}`);
            } else {
                console.log(line);
            }
        });

        if (hasPagination) {
            const currentPage = Math.floor(scrollOffset / maxEntries) + 1;
            const totalPages = Math.ceil(totalEntries / maxEntries);
            console.log(`─ ${BOLD}${currentPage}${RESET}/${totalPages} ${totalEntries} items`);
        }
    };

    const cleanupAndExit = (code) => {
        process.stdin.setRawMode(originalRawMode);
        process.stdin.pause();
        process.exit(code);
    };

    const askQuestion = (question) => {
        return new Promise(resolve => {
            const rl = readline.createInterface({
                input: process.stdin,
                output: process.stdout,
                terminal: false  // Don't use terminal mode to avoid conflicts
            });
            
            rl.question(question + ' ', (answer) => {
                rl.close();
                resolve(answer.trim());
            });
        });
    };

    // ========================================================
    //  ONE-PAGE WIZARD key reader with LEFT-ARROW = BACK.
    //
    //  Used only inside the generate flow. Instead of printing a
    //  fresh prompt each time, the whole wizard is rendered on a
    //  single page and only the focused row is edited here.
    //
    //  Behavior:
    //    * printable keys are appended to the current value and echoed
    //    * Backspace removes the last character
    //    * Enter submits the value   -> { type: 'value', value }
    //    * LEFT ARROW                -> { type: 'back' }
    //    * Ctrl+C                    -> { type: 'back' } (safe: caller
    //                                   steps back; at the first step
    //                                   it exits the generate flow)
    // ========================================================
    const askStepWithBack = (label, initialValue = '', defaultValue = null) => {
        return new Promise(resolve => {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.setEncoding('utf8');

            let buffer = String(initialValue == null ? '' : initialValue);

            // Print the label + current buffer on the current line.
            process.stdout.write(`${label} ${buffer}`);

            const finishBack = () => {
                process.stdin.removeListener('data', onData);
                process.stdout.write('\n');
                resolve({ type: 'back' });
            };

            const finishValue = () => {
                process.stdin.removeListener('data', onData);
                process.stdout.write('\n');
                const trimmed = buffer.trim();
                const value = (trimmed === '' && defaultValue !== null)
                    ? String(defaultValue)
                    : trimmed;
                resolve({ type: 'value', value });
            };

            const onData = (key) => {
                if (key === '\u0003') { finishBack(); return; }

                if (key === '\r' || key === '\n') { finishValue(); return; }

                // LEFT ARROW - cascade back one step (single keypress).
                if (key === '\u001b[D') { finishBack(); return; }

                if (key === '\u007f' || key === '\b') {
                    if (buffer.length > 0) {
                        buffer = buffer.slice(0, -1);
                        process.stdout.write('\b \b');
                    }
                    return;
                }

                // Ignore other escape sequences (up/down/right arrows, etc).
                if (key.startsWith('\u001b')) return;

                // Ignore non-printable control chars.
                if (key.length === 1 && key.charCodeAt(0) < 32) return;

                buffer += key;
                process.stdout.write(key);
            };

            process.stdin.on('data', onData);
        });
    };

    // ========================================================
    //  NUMERIC key reader with a LIVE estimate rendered inline.
    //
    //  Used for the split-token and split-parts rows so the user
    //  sees the estimated part count / tokens-per-part update on
    //  every keystroke. Same behaviour as askStepWithBack for
    //  Enter / Left Arrow / Ctrl+C / Backspace, but ONLY digits
    //  are accepted and an estimateFn(n) result is printed in
    //  MAGENTA next to the buffer.
    // ========================================================
    const askNumericWithLiveEstimate = (label, initialValue, defaultValue, estimateFn) => {
        return new Promise(resolve => {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.setEncoding('utf8');

            let buffer = String(initialValue == null ? '' : initialValue);

            const render = () => {
                process.stdout.write('\r\x1b[K');
                process.stdout.write(`${label} ${buffer}`);
                const num = parseInt(buffer, 10);
                if (Number.isFinite(num) && num > 0 && typeof estimateFn === 'function') {
                    const est = estimateFn(num);
                    if (est) {
                        process.stdout.write(`  ${MAGENTA}${est}${RESET}`);
                    }
                }
            };

            render();

            const finishBack = () => {
                process.stdin.removeListener('data', onData);
                process.stdout.write('\n');
                resolve({ type: 'back' });
            };

            const finishValue = () => {
                process.stdin.removeListener('data', onData);
                process.stdout.write('\n');
                const trimmed = buffer.trim();
                const value = (trimmed === '' && defaultValue !== null)
                    ? String(defaultValue)
                    : trimmed;
                resolve({ type: 'value', value });
            };

            const onData = (key) => {
                if (key === '\u0003') { finishBack(); return; }
                if (key === '\r' || key === '\n') { finishValue(); return; }
                if (key === '\u001b[D') { finishBack(); return; }

                if (key === '\u007f' || key === '\b') {
                    if (buffer.length > 0) {
                        buffer = buffer.slice(0, -1);
                        render();
                    }
                    return;
                }

                if (key.startsWith('\u001b')) return;
                if (key.length === 1 && key.charCodeAt(0) < 32) return;

                // Numeric input: accept digits only.
                if (/^\d+$/.test(key)) {
                    buffer += key;
                    render();
                }
            };

            process.stdin.on('data', onData);
        });
    };

    // ========================================================
    //  Generate flow (CUSTOMIZE WIZARD) - extracted so both the
    //  main menu and the find-results view can trigger it with
    //  the C key.
    // ========================================================
    async function handleGenerate() {
        // Detach the browser key handler FIRST, even on the early
        // "no files selected" return path. This prevents a duplicate
        // listener from being attached when the wizard is invoked
        // repeatedly without any files selected (listener-accumulation
        // bug). Removing a non-attached listener is a no-op, so this
        // is safe when called from the find-results view too.
        process.stdin.removeListener('data', onKeypress);

        if (selectedFiles.size === 0) {
            console.log('\nNo files selected.');
            render();
            return;
        }

        // Temporarily disable raw mode for interactive prompts.
        process.stdin.setRawMode(false);

        // ============================================================
        //  ONE-PAGE WIZARD + CASCADE BACK
        //
        //  The whole generate flow is rendered as a single page
        //  (a form-like summary). Every prompt is a row on that page.
        //
        //  As you move through steps the page is REDRAWN, filling in
        //  the rows behind you and highlighting the current row.
        //
        //  Pressing the LEFT ARROW KEY at any step moves the focus to
        //  the PREVIOUS row - a true one-page cascade. The value of
        //  the row you land on is editable again, and any state that
        //  was applied by steps AFTER it is cleanly undone.
        //
        //  The AI REQUEST/DEMAND row instead opens the robust multi-
        //  line text editor (openTextEditor). Cancelling that editor
        //  (Esc / Ctrl+C) behaves exactly like pressing LEFT ARROW:
        //  it steps back to the previous row.
        // ============================================================
        let jsFiles = [...selectedFiles].filter(isJavaScriptFile);

        // Track what THIS session added so we can undo cleanly on "back".
        const sessionParsedFiles = new Set();
        const sessionRefFiles = new Set();

        // The ordered list of "rows" in the wizard. Each row is a step.
        // A row is only shown when its `visible()` returns true.
        const ROW = {
            LOAD_RECENT: 'load-recent',
            PARSE: 'parse',
            PARSE_FILES: 'parse-files',
            REF: 'ref',
            REF_FILES: 'ref-files',
            AI: 'ai',
            DEMAND: 'demand',
            FORMAT: 'format',
            DEEPTHINK: 'deepthink',
            DEEPTHINK_TOKENS: 'deepthink-tokens',
            DEEPTHINK_STRATEGY: 'deepthink-strategy',
            DEEPTHINK_CUSTOM: 'deepthink-custom',
            SPLIT: 'split',
            SPLIT_MODE: 'split-mode',
            SPLIT_TOKENS: 'split-tokens',
            SPLIT_PARTS: 'split-parts',
            SAVE: 'save',
        };

        // State driven by the wizard rows.
        let parseChoice = 'no';           // 'yes' | 'no'
        let filesToParse = [];            // resolved js paths
        let refChoice = 'no';             // 'yes' | 'no'
        let filesToMarkRef = [];          // resolved selected paths
        let includeInstructions = true;   // bool (default: yes)
        let userDemand = '';              // string (may be multi-line)
        let outputFormat = 'tagged';      // 'full' | 'tagged' | 'both' | 'codeonly' (default: tagged)
        let deepthinkInstruction = false; // bool (default: OFF - user must opt in)
        let deepthinkBudget = 4000;       // int  (default: 4000 tokens ~= one minute)
        let deepthinkStrategy = 'auto';   // string ('auto'|'socratic'|...|'custom')
        let deepthinkCustomStrategy = ''; // string (only used when strategy === 'custom')
        let splitEnabled = !!structDefaultSplit;  // bool (default: OFF, ON when re-opened from struct_parts/)
        let splitMode = structDefaultSplit ? structDefaultSplit.splitMode : 'tokens';         // 'tokens' | 'parts' (default: tokens)
        let splitTokensPerPart = structDefaultSplit ? structDefaultSplit.splitTokensPerPart : 27000;   // int (default: 27000 tokens per part)
        let splitPartsCount = structDefaultSplit ? structDefaultSplit.splitPartsCount : 5;          // int (default: 5 parts, only used when splitMode='parts')
        let saveName = '';                // string

        // Recent generations cache for the wizard's LOAD_RECENT row.
        let wizardRecentGenerations = await loadRecentGenerations();

        // Estimated total struct tokens used ONLY for the live split
        // previews in the wizard. The actual split runs on the real
        // generated content so this is just a helpful forecast.
        //
        // NOTE: `totalTokens` already reflects PARSED (filtered) sizes
        // for files that have been parsed in this session - the parse
        // handler updates `selectedTokenCounts` and `totalTokens` on
        // parse and restores them on un-parse. So the estimate below
        // stays in sync with what `generateStruct` will actually emit.
        const STRUCT_OVERHEAD_TOKENS = 5000;
        const estimatedStructTokens = () =>
            totalTokens + (includeInstructions ? STRUCT_OVERHEAD_TOKENS : 0);

        // Which rows are currently part of the flow (some are conditional).
        const visibleRows = () => {
            const rows = [];
            if (wizardRecentGenerations.length > 0) rows.push(ROW.LOAD_RECENT);
            if (jsFiles.length > 0) {
                rows.push(ROW.PARSE);
                if (parseChoice === 'yes') rows.push(ROW.PARSE_FILES);
            }
            rows.push(ROW.REF);
            if (refChoice === 'yes') rows.push(ROW.REF_FILES);
            rows.push(ROW.AI);
            if (includeInstructions) {
                rows.push(ROW.DEMAND);
                rows.push(ROW.FORMAT);
                rows.push(ROW.DEEPTHINK);
                if (deepthinkInstruction) {
                    rows.push(ROW.DEEPTHINK_TOKENS);
                    rows.push(ROW.DEEPTHINK_STRATEGY);
                    if (deepthinkStrategy === 'custom') {
                        rows.push(ROW.DEEPTHINK_CUSTOM);
                    }
                }
                rows.push(ROW.SPLIT);
                if (splitEnabled) {
                    rows.push(ROW.SPLIT_MODE);
                    if (splitMode === 'tokens') rows.push(ROW.SPLIT_TOKENS);
                    else rows.push(ROW.SPLIT_PARTS);
                }
            }
            rows.push(ROW.SAVE);
            return rows;
        };

        // The step that should be focused AFTER the given one, based on
        // the current state. Used when Enter is pressed on a row.
        const nextRow = (current) => {
            const rows = visibleRows();
            const idx = rows.indexOf(current);
            if (idx === -1) return rows[rows.length - 1];
            return rows[Math.min(idx + 1, rows.length - 1)];
        };

        // The step that should be focused BEFORE the given one, based on
        // the current state. Used when Left Arrow is pressed on a row.
        // Returns null when we are already at the first row.
        const prevRow = (current) => {
            const rows = visibleRows();
            const idx = rows.indexOf(current);
            if (idx <= 0) return null;
            return rows[idx - 1];
        };

        // Undo any state that was ADDED while sitting on the given row,
        // so stepping back leaves no trace from that row's actions.
        const undoRowState = (fromRow) => {
            if (fromRow === ROW.PARSE_FILES) {
                // Undo parsing done in this session when re-editing this row.
                // Also restore the ORIGINAL (pre-parse) token count for each
                // file, so the browser header, the selected-files view and
                // the wizard previews all go back to showing the real
                // on-disk size again.
                for (const f of sessionParsedFiles) {
                    const info = parsedFiles.get(f);
                    parsedFiles.delete(f);
                    if (info && Number.isFinite(info.originalSize) && info.originalSize > 0) {
                        const originalTokenCount = Math.max(1, Math.round(info.originalSize / 4));
                        const currentTokenCount = selectedTokenCounts.get(f) || 0;
                        selectedTokenCounts.set(f, originalTokenCount);
                        totalTokens += (originalTokenCount - currentTokenCount);
                    }
                }
                sessionParsedFiles.clear();
            }
            if (fromRow === ROW.REF_FILES) {
                // Undo reference-only marks done in this session.
                for (const f of sessionRefFiles) referenceOnlyFiles.delete(f);
                sessionRefFiles.clear();
            }
        };

        // Apply a picked recent-generation record to THIS wizard's state
        // (files + re-parse happen via applyRecentGeneration).
        const applyRecordToWizard = async (picked) => {
            const result = await applyRecentGeneration(picked);
            jsFiles = [...selectedFiles].filter(isJavaScriptFile);

            userDemand = picked.userDemand || '';
            includeInstructions = typeof picked.includeInstructions === 'boolean' ? picked.includeInstructions : true;
            outputFormat = picked.outputFormat || 'tagged';
            deepthinkInstruction = !!picked.deepthinkInstruction;
            deepthinkBudget = Number.isFinite(picked.deepthinkBudget) ? picked.deepthinkBudget : 4000;
            deepthinkStrategy = picked.deepthinkStrategy || 'auto';
            deepthinkCustomStrategy = picked.deepthinkCustomStrategy || '';
            splitEnabled = !!picked.splitEnabled;
            splitMode = picked.splitMode || 'tokens';
            splitTokensPerPart = Number.isFinite(picked.splitTokensPerPart) ? picked.splitTokensPerPart : 27000;
            splitPartsCount = Number.isFinite(picked.splitPartsCount) ? picked.splitPartsCount : 5;

            sessionParsedFiles.clear();
            if (parsedFiles.size > 0) {
                parseChoice = 'yes';
                filesToParse = [...parsedFiles.keys()];
                for (const f of filesToParse) sessionParsedFiles.add(f);
            } else {
                parseChoice = 'no';
                filesToParse = [];
            }

            sessionRefFiles.clear();
            if (referenceOnlyFiles.size > 0) {
                refChoice = 'yes';
                filesToMarkRef = [...referenceOnlyFiles];
                for (const f of filesToMarkRef) sessionRefFiles.add(f);
            } else {
                refChoice = 'no';
                filesToMarkRef = [];
            }

            return result;
        };

        // Format a row's current value for the summary display.
        const rowValueText = (row) => {
            switch (row) {
                case ROW.LOAD_RECENT:
                    return `${wizardRecentGenerations.length} available`;
                case ROW.PARSE:
                    return jsFiles.length === 0 ? '(skipped - no JS files)' : (parseChoice === 'yes' ? 'yes' : 'no');
                case ROW.PARSE_FILES:
                    return filesToParse.length === 0
                        ? 'none'
                        : filesToParse.map(f => path.basename(f)).join(', ');
                case ROW.REF:
                    return refChoice === 'yes' ? 'yes' : 'no';
                case ROW.REF_FILES:
                    return filesToMarkRef.length === 0
                        ? 'none'
                        : filesToMarkRef.map(f => path.basename(f)).join(', ');
                case ROW.AI:
                    return includeInstructions ? 'yes' : 'no';
                case ROW.DEMAND: {
                    if (!userDemand) return '(empty)';
                    const demandLines = userDemand.split('\n');
                    const firstLine = demandLines[0];
                    return demandLines.length > 1
                        ? `${firstLine}  [${demandLines.length} lines]`
                        : firstLine;
                }
                case ROW.FORMAT:
                    if (outputFormat === 'tagged') return 'Tagged replacements';
                    if (outputFormat === 'both') return 'Both';
                    if (outputFormat === 'codeonly') return 'Full code only (no tags)';
                    return 'Full files';
                case ROW.DEEPTHINK:
                    return deepthinkInstruction ? 'yes' : 'no';
                case ROW.DEEPTHINK_TOKENS:
                    return `${formatNumber(deepthinkBudget)} tokens`;
                case ROW.DEEPTHINK_STRATEGY:
                    return deepthinkStrategy;
                case ROW.DEEPTHINK_CUSTOM:
                    if (!deepthinkCustomStrategy) return '(empty)';
                    {
                        const sLines = deepthinkCustomStrategy.split('\n');
                        const sFirst = sLines[0];
                        return sLines.length > 1
                            ? `${sFirst}  [${sLines.length} lines]`
                            : sFirst;
                    }
                case ROW.SPLIT:
                    return splitEnabled ? 'yes' : 'no';
                case ROW.SPLIT_MODE:
                    return splitMode === 'parts' ? 'By number of parts' : 'By tokens per part';
                case ROW.SPLIT_TOKENS: {
                    const est = estimatedStructTokens();
                    const parts = Math.max(1, Math.ceil(est / Math.max(1, splitTokensPerPart)));
                    return `${formatNumber(splitTokensPerPart)} tok/part  (~${parts} part${parts === 1 ? '' : 's'})`;
                }
                case ROW.SPLIT_PARTS: {
                    const est = estimatedStructTokens();
                    const perPart = Math.max(1, Math.ceil(est / Math.max(1, splitPartsCount)));
                    return `${splitPartsCount} part${splitPartsCount === 1 ? '' : 's'}  (~${formatNumber(perPart)} tok each)`;
                }
                case ROW.SAVE:
                    return saveName || '(empty)';
                default:
                    return '';
            }
        };

        // Human-readable label for a row.
        const rowLabelText = (row) => {
            switch (row) {
                case ROW.LOAD_RECENT: return 'Load a recent generation?';
                case ROW.PARSE: return 'Parse JS files with CodeParser?';
                case ROW.PARSE_FILES: return '  Which files to parse?';
                case ROW.REF: return 'Mark files as reference-only?';
                case ROW.REF_FILES: return '  Which files are reference-only?';
                case ROW.AI: return 'Add AI instructions?';
                case ROW.DEMAND: return '  AI request/demand:';
                case ROW.FORMAT: return '  Output format:';
                case ROW.DEEPTHINK: return '  Add deep-thinking <thinking> instruction?';
                case ROW.DEEPTHINK_TOKENS: return '    Thinking token budget:';
                case ROW.DEEPTHINK_STRATEGY: return '    Thinking strategy:';
                case ROW.DEEPTHINK_CUSTOM: return '    Custom strategy text:';
                case ROW.SPLIT: return '  Split struct.txt into multiple parts?';
                case ROW.SPLIT_MODE: return '    Split mode:';
                case ROW.SPLIT_TOKENS: return '    Tokens per part:';
                case ROW.SPLIT_PARTS: return '    Number of parts:';
                case ROW.SAVE: return 'Save session as (empty to skip):';
                default: return '';
            }
        };

        // Render the entire wizard page with the focused row highlighted.
        const renderWizardPage = (focusedRow) => {
            // Persist the wizard state so `-r` can resume at this exact
            // row with all wizard answers intact.
            {
                const parsedState = {};
                for (const [fp, info] of parsedFiles.entries()) {
                    parsedState[fp] = { selection: info.selection || null };
                }
                persistInProgress({
                    version: 1,
                    files: [...selectedFiles],
                    includeInstructions,
                    userDemand,
                    outputFormat,
                    parsed: parsedState,
                    referenceOnly: [...referenceOnlyFiles],
                    deepthinkInstruction,
                    deepthinkBudget,
                    deepthinkStrategy,
                    deepthinkCustomStrategy,
                    splitEnabled,
                    splitMode,
                    splitTokensPerPart,
                    splitPartsCount,
                    context: 'wizard',
                    wizard: {
                        enabled: true,
                        lastRow: focusedRow,
                        parseChoice,
                        refChoice,
                    },
                });
            }

            clearScreen();

            console.log(`${BOLD}${GREEN}=== GENERATE STRUCT ===${RESET}`);
            console.log(`${BOLD}${BLUE}Step-by-step wizard${RESET}  ${MAGENTA}(← Left Arrow = back one step, Enter = confirm)${RESET}`);
            console.log('─'.repeat(process.stdout.columns || 80));
            console.log(`${BOLD}Selected:${RESET} ${selectedFiles.size} file(s) | ${BOLD}Tokens:${RESET} ${formatNumber(totalTokens)}`);
            if (wizardRecentGenerations.length > 0) {
                console.log(`${MAGENTA}⏱  Recent generations:${RESET}`);
                wizardRecentGenerations.slice(0, 3).forEach((rec, i) => {
                    const fileCount = Array.isArray(rec.files) ? rec.files.length : 0;
                    const tokStr = Number.isFinite(rec.totalTokens) ? ` - ~${formatNumber(rec.totalTokens)} tokens` : '';
                    console.log(`    ${MAGENTA}${i + 1}. ${formatRelativeTime(rec.savedAt)}${RESET} - ${fileCount} file(s)${tokStr}`);
                });
                if (wizardRecentGenerations.length > 3) {
                    console.log(`    ${MAGENTA}... and ${wizardRecentGenerations.length - 3} more${RESET}`);
                }
            }
            console.log('─'.repeat(process.stdout.columns || 80));

            const rows = visibleRows();

            // Compute the index of the focused row so we can color it.
            const focusedIdx = rows.indexOf(focusedRow);

            rows.forEach((row, idx) => {
                const label = rowLabelText(row);
                const value = rowValueText(row);

                // Rows before focus are "done", rows after are "future".
                let statusIcon;
                let statusColor;
                if (idx < focusedIdx) {
                    statusIcon = '✔';
                    statusColor = GREEN;
                } else if (idx === focusedIdx) {
                    statusIcon = '▶';
                    statusColor = YELLOW;
                } else {
                    statusIcon = '·';
                    statusColor = MAGENTA;
                }

                const line = `${statusColor}[${statusIcon}]${RESET} ${label} ${BOLD}${value}${RESET}`;

                if (idx === focusedIdx) {
                    console.log(`${REVERSE}${line}${RESET}`);
                } else if (idx < focusedIdx) {
                    console.log(line);
                } else {
                    // Dim future rows a bit (use plain text, color only icon).
                    console.log(`${line}`);
                }
            });

            console.log('─'.repeat(process.stdout.columns || 80));

            if (focusedIdx === 0) {
                console.log(`${MAGENTA}At the first step. Left Arrow cancels generate and returns to file selection.${RESET}`);
            }
        };

        // Main loop - drives the one-page wizard.
        // `currentRow` is the row currently being edited.
        // A special value of `null` means the wizard is done / exiting.
        let currentRow = jsFiles.length > 0 ? ROW.PARSE : ROW.REF;
        let exitGenerate = false;
        let generated = false;

        // ============================================================
        //  RESUME from a pending wizard state (set by `node Struct.js last`).
        //  Restores all wizard answers and jumps to the last flow step.
        // ============================================================
        if (pendingWizardResume) {
            const resume = pendingWizardResume;
            pendingWizardResume = null;

            if (resume.parseChoice === 'yes') {
                parseChoice = 'yes';
                filesToParse = [...parsedFiles.keys()];
                for (const f of filesToParse) sessionParsedFiles.add(f);
            }
            if (resume.refChoice === 'yes') {
                refChoice = 'yes';
                filesToMarkRef = [...referenceOnlyFiles];
                for (const f of filesToMarkRef) sessionRefFiles.add(f);
            }

            if (initialState) {
                if (typeof initialState.includeInstructions === 'boolean') {
                    includeInstructions = initialState.includeInstructions;
                }
                if (typeof initialState.userDemand === 'string') {
                    userDemand = initialState.userDemand;
                }
                if (typeof initialState.outputFormat === 'string') {
                    outputFormat = initialState.outputFormat;
                }
                if (typeof initialState.deepthinkInstruction === 'boolean') {
                    deepthinkInstruction = initialState.deepthinkInstruction;
                }
                if (Number.isFinite(initialState.deepthinkBudget) && initialState.deepthinkBudget > 0) {
                    deepthinkBudget = initialState.deepthinkBudget;
                }
                if (typeof initialState.deepthinkStrategy === 'string') {
                    deepthinkStrategy = initialState.deepthinkStrategy;
                }
                if (typeof initialState.deepthinkCustomStrategy === 'string') {
                    deepthinkCustomStrategy = initialState.deepthinkCustomStrategy;
                }
                if (typeof initialState.splitEnabled === 'boolean') {
                    splitEnabled = initialState.splitEnabled;
                }
                if (typeof initialState.splitMode === 'string') {
                    splitMode = initialState.splitMode;
                }
                if (Number.isFinite(initialState.splitTokensPerPart) && initialState.splitTokensPerPart > 0) {
                    splitTokensPerPart = initialState.splitTokensPerPart;
                }
                if (Number.isFinite(initialState.splitPartsCount) && initialState.splitPartsCount > 0) {
                    splitPartsCount = initialState.splitPartsCount;
                }
            }

            // Resume at the saved row when resuming from an in-progress
            // session (fall back to SAVE for legacy saves that do not
            // carry a specific row).
            const validRows = Object.values(ROW);
            currentRow = (resume.lastRow && validRows.includes(resume.lastRow))
                ? resume.lastRow
                : ROW.SAVE;
        }

        while (!exitGenerate && !generated) {
            renderWizardPage(currentRow);

            // Show contextual hints for the row about to be edited.
            if (currentRow === ROW.PARSE_FILES) {
                console.log(`\n${BOLD}JavaScript files available for parsing:${RESET}`);
                jsFiles.forEach((file, idx) => {
                    const alreadyParsed = parsedFiles.has(file) ? ' (already parsed)' : '';
                    console.log(`  ${idx + 1}. ${path.basename(file)}${alreadyParsed}`);
                });
            } else if (currentRow === ROW.REF_FILES) {
                console.log(`\n${BOLD}Selected files:${RESET}`);
                const allSelected = [...selectedFiles];
                allSelected.forEach((file, idx) => {
                    const alreadyRef = referenceOnlyFiles.has(file) ? ' (already marked)' : '';
                    console.log(`  ${idx + 1}. ${path.basename(file)}${alreadyRef}`);
                });
            } else if (currentRow === ROW.FORMAT) {
                console.log(`\n  ${BOLD}1${RESET} = Full files   ${BOLD}2${RESET} = Tagged replacements   ${BOLD}3${RESET} = Both   ${BOLD}4${RESET} = Full code only (no tags, no abbreviations)`);
                if (parsedFiles.size > 0) {
                    console.log(`  ${YELLOW}💡 You have parsed files - option 2 (Tagged) works better.${RESET}`);
                }
            } else if (currentRow === ROW.DEEPTHINK) {
                console.log(`\n  ${BOLD}When enabled${RESET}, an instruction is added telling the AI to`);
                console.log(`  think EXTREMELY deeply, wrapping all reasoning in ${MAGENTA}<thinking> ... </thinking>${RESET}`);
                console.log(`  tags BEFORE generating the actual response. ${YELLOW}Default: no (off).${RESET}`);
            } else if (currentRow === ROW.DEEPTHINK_TOKENS) {
                console.log(`\n  ${BOLD}Pick a thinking token budget:${RESET}`);
                DEEPTHINK_TOKEN_PRESETS.forEach(p => {
                    if (p.budget === null) {
                        console.log(`  ${BOLD}${p.key}${RESET} = ${p.label}`);
                    } else {
                        const mark = (deepthinkBudget === p.budget) ? `${GREEN} (current)${RESET}` : '';
                        console.log(`  ${BOLD}${p.key}${RESET} = ${p.label}${mark}`);
                    }
                });
                console.log(`\n  ${MAGENTA}Tip:${RESET} ~4.000 tokens is about one full minute of continuous thinking.`);
            } else if (currentRow === ROW.DEEPTHINK_STRATEGY) {
                console.log(`\n  ${BOLD}Pick a reasoning strategy:${RESET}`);
                DEEPTHINK_STRATEGY_PRESETS.forEach(p => {
                    const mark = (deepthinkStrategy === p.strategy) ? `${GREEN} (current)${RESET}` : '';
                    console.log(`  ${BOLD}${p.key}${RESET} = ${p.label}${mark}`);
                });
                console.log(`\n  ${MAGENTA}Auto${RESET} lets the AI select the single strategy that best fits your request.`);
            } else if (currentRow === ROW.SPLIT) {
                console.log(`\n  ${BOLD}When enabled${RESET}, the generated struct is split into multiple part files`);
                console.log(`  inside a ${YELLOW}struct_parts/${RESET} directory. Splitting happens at FILE boundaries`);
                console.log(`  (a file is never cut in the middle) and the first part is prepended with a`);
                console.log(`  notice telling the AI the total number of parts. ${YELLOW}Default: no (off).${RESET}`);
            } else if (currentRow === ROW.SPLIT_MODE) {
                console.log(`\n  ${BOLD}1${RESET} = By tokens per part (default, smart split)`);
                console.log(`  ${BOLD}2${RESET} = By number of parts (equal-sized target)`);
                const est = estimatedStructTokens();
                console.log(`\n  ${MAGENTA}Estimated total struct:${RESET} ${formatNumber(est)} tokens`);
            } else if (currentRow === ROW.SPLIT_TOKENS) {
                const est = estimatedStructTokens();
                const parts = Math.max(1, Math.ceil(est / Math.max(1, splitTokensPerPart)));
                console.log(`\n  ${BOLD}Target tokens per part${RESET} (default 27000). The last part may be`);
                console.log(`  smaller if the content finishes before the quota.`);
                console.log(`  ${MAGENTA}Live estimate:${RESET} ~${parts} part(s) @ ~${formatNumber(splitTokensPerPart)} tokens each`);
                console.log(`  ${MAGENTA}(actual count may vary slightly - it uses real FILE boundaries)${RESET}`);
            } else if (currentRow === ROW.SPLIT_PARTS) {
                const est = estimatedStructTokens();
                const perPart = Math.max(1, Math.ceil(est / Math.max(1, splitPartsCount)));
                console.log(`\n  ${BOLD}Target number of parts${RESET} (default 5). Parts will be approximately`);
                console.log(`  equal-sized, ending at FILE boundaries.`);
                console.log(`  ${MAGENTA}Live estimate:${RESET} ~${formatNumber(perPart)} tokens per part`);
                console.log(`  ${MAGENTA}(actual count may vary slightly - it uses real FILE boundaries)${RESET}`);
            }

            // Ask this row's question (single-line, ← = back).
            let res;

            switch (currentRow) {
                case ROW.LOAD_RECENT: {
                    res = await askStepWithBack(
                        `${BOLD}Load a recent generation? (y/n):${RESET}`,
                        '',
                        'n'
                    );
                    if (res.type === 'back') { exitGenerate = true; break; }

                    const a = res.value.toLowerCase();
                    if (a === 'y' || a === 'yes') {
                        const records = await loadRecentGenerations();
                        wizardRecentGenerations = records;
                        if (records.length > 0) {
                            const picked = await showRecentGenerationsPicker(records);
                            if (picked) {
                                const result = await applyRecordToWizard(picked);
                                process.stdin.setRawMode(false);
                                clearScreen();
                                console.log(`${GREEN}${BOLD}Loaded recent generation from ${formatRelativeTime(picked.savedAt)}${RESET}`);
                                console.log(`Files selected: ${selectedFiles.size} | Tokens: ${formatNumber(totalTokens)}`);
                                if (result.missing.length > 0) {
                                    console.log(`\n${YELLOW}⚠️  ${result.missing.length} saved file(s) no longer exist and were skipped:${RESET}`);
                                    result.missing.forEach(f => console.log(`  • ${f}`));
                                }
                                if (result.conflicts.length > 0) {
                                    console.log(`\n${RED}${BOLD}⚠️  PARSER CONFLICTS detected - the code parser configuration changed:${RESET}`);
                                    for (const c of result.conflicts) {
                                        console.log(`  ${RED}• ${path.basename(c.file)}${RESET}`);
                                        c.issues.forEach(issue => console.log(`      - ${issue}`));
                                    }
                                } else {
                                    console.log(`\n${GREEN}No parser conflicts detected.${RESET}`);
                                }
                                await askQuestion('Press Enter to continue...');
                                currentRow = ROW.SAVE;
                                break;
                            }
                        }
                    }
                    currentRow = nextRow(ROW.LOAD_RECENT);
                    break;
                }

                case ROW.PARSE: {
                    res = await askStepWithBack(
                        `${BOLD}Parse JS files with CodeParser? (y/n):${RESET}`,
                        '',
                        'n'
                    );
                    if (res.type === 'back') { exitGenerate = true; break; }

                    const a = res.value.toLowerCase();
                    parseChoice = (a === 'y' || a === 'yes') ? 'yes' : 'no';
                    if (parseChoice === 'no') {
                        filesToParse = [];
                        undoRowState(ROW.PARSE_FILES);
                    }
                    currentRow = nextRow(ROW.PARSE);
                    break;
                }

                case ROW.PARSE_FILES: {
                    res = await askStepWithBack(
                        `${BOLD}Which files? (all | 1,3,5 | 2-4 | none):${RESET}`,
                        '',
                        'none'
                    );
                    if (res.type === 'back') {
                        undoRowState(ROW.PARSE_FILES);
                        currentRow = prevRow(ROW.PARSE_FILES);
                        break;
                    }

                    const a = res.value.toLowerCase();
                    if (a === 'none' || a === '') {
                        filesToParse = [];
                    } else if (a === 'all') {
                        filesToParse = [...jsFiles];
                    } else {
                        const indexes = parseIndexes(res.value, jsFiles.length);
                        filesToParse = indexes.map(i => jsFiles[i]);
                    }

                    // Run the parser NOW for each chosen file (this row's action).
                    // Because undoRowState(ROW.PARSE_FILES) is called when we
                    // step back OR before re-applying, this remains idempotent.
                    for (const filePath of filesToParse) {
                        // Skip files already parsed in THIS session (avoids
                        // re-opening the menu if the user just presses Enter
                        // again after tweaking the index list).
                        if (sessionParsedFiles.has(filePath) && parsedFiles.has(filePath)) continue;

                        console.log(`\n${YELLOW}${'='.repeat(50)}${RESET}`);
                        console.log(`${YELLOW}=== Parsing: ${path.basename(filePath)} ===${RESET}`);
                        console.log(`${YELLOW}${'='.repeat(50)}${RESET}`);

                        const parseResult = await runParserMenu(filePath);

                        if (parseResult) {
                            const originalContent = await fs.readFile(filePath, 'utf8');
                            parsedFiles.set(filePath, {
                                parsedContent: parseResult.content,
                                originalSize: originalContent.length,
                                parsedSize: parseResult.content.length,
                                stats: parseResult.stats,
                                notes: parseResult.notes,
                                validation: parseResult.validation,
                                selection: parseResult.selection,
                            });
                            sessionParsedFiles.add(filePath);

                            // NEW: Update the selected token count so the
                            // browser header, selected-files view and the
                            // wizard previews reflect the PARSED (filtered)
                            // size instead of the original on-disk size.
                            const parsedTokenCount = Math.max(1, Math.round(parseResult.content.length / 4));
                            const previousTokenCount = selectedTokenCounts.get(filePath) || 0;
                            selectedTokenCounts.set(filePath, parsedTokenCount);
                            totalTokens += (parsedTokenCount - previousTokenCount);

                            console.log(`\n${GREEN}✓ ${path.basename(filePath)} parsed successfully${RESET}`);
                        }
                    }

                    currentRow = nextRow(ROW.PARSE_FILES);
                    break;
                }

                case ROW.REF: {
                    res = await askStepWithBack(
                        `${BOLD}Mark files as reference-only? (y/n):${RESET}`,
                        '',
                        'n'
                    );
                    if (res.type === 'back') {
                        // Leaving REF undoes any reference-only marks it created.
                        undoRowState(ROW.REF_FILES);
                        const prev = prevRow(ROW.REF);
                        if (prev === null) { exitGenerate = true; break; }
                        currentRow = prev;
                        break;
                    }

                    const a = res.value.toLowerCase();
                    refChoice = (a === 'y' || a === 'yes') ? 'yes' : 'no';
                    if (refChoice === 'no') {
                        filesToMarkRef = [];
                        undoRowState(ROW.REF_FILES);
                    }
                    currentRow = nextRow(ROW.REF);
                    break;
                }

                case ROW.REF_FILES: {
                    res = await askStepWithBack(
                        `${BOLD}Which files reference-only? (all | 1,3,5 | 2-4 | none):${RESET}`,
                        '',
                        'none'
                    );
                    if (res.type === 'back') {
                        undoRowState(ROW.REF_FILES);
                        currentRow = prevRow(ROW.REF_FILES);
                        break;
                    }

                    const a = res.value.toLowerCase();
                    const allSelected = [...selectedFiles];
                    if (a === 'none' || a === '') {
                        filesToMarkRef = [];
                    } else if (a === 'all') {
                        filesToMarkRef = [...allSelected];
                    } else {
                        const indexes = parseIndexes(res.value, allSelected.length);
                        filesToMarkRef = indexes.map(i => allSelected[i]);
                    }

                    // Apply marks for this row's choice. Undo first so that
                    // pressing Enter again after editing the list is clean.
                    undoRowState(ROW.REF_FILES);
                    for (const filePath of filesToMarkRef) {
                        referenceOnlyFiles.add(filePath);
                        sessionRefFiles.add(filePath);
                    }
                    if (filesToMarkRef.length > 0) {
                        console.log(`\n${GREEN}Marked ${filesToMarkRef.length} file(s) as reference-only.${RESET}`);
                    }

                    currentRow = nextRow(ROW.REF_FILES);
                    break;
                }

                case ROW.AI: {
                    res = await askStepWithBack(
                        `${BOLD}Add AI instructions? (y/n):${RESET}`,
                        '',
                        'y'
                    );
                    if (res.type === 'back') {
                        // Stepping back from AI lands on the previous visible row.
                        const prev = prevRow(ROW.AI);
                        if (prev === null) { exitGenerate = true; break; }
                        currentRow = prev;
                        break;
                    }

                    const a = res.value.toLowerCase();
                    includeInstructions = (a === 'y' || a === 'yes');
                    if (!includeInstructions) {
                        userDemand = '';
                        outputFormat = 'tagged';
                        deepthinkInstruction = false;
                        splitEnabled = false;
                    }
                    currentRow = nextRow(ROW.AI);
                    break;
                }

                case ROW.DEMAND: {
                    // Robust nano-like multi-line editor for the user request.
                    // Cancelling (Esc / Ctrl+C) behaves like Left Arrow:
                    // it steps back to the previous row.
                    const editResult = await openTextEditor(userDemand || '', 'AI REQUEST/DEMAND');
                    if (editResult.type === 'cancel') {
                        currentRow = prevRow(ROW.DEMAND);
                        break;
                    }
                    userDemand = editResult.value;
                    currentRow = nextRow(ROW.DEMAND);
                    break;
                }

                case ROW.FORMAT: {
                    res = await askStepWithBack(
                        `${BOLD}Output format (1/2/3/4):${RESET}`,
                        '',
                        '2'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.FORMAT);
                        break;
                    }

                    if (res.value === '2') outputFormat = 'tagged';
                    else if (res.value === '3') outputFormat = 'both';
                    else if (res.value === '4') outputFormat = 'codeonly';
                    else outputFormat = 'full';

                    currentRow = nextRow(ROW.FORMAT);
                    break;
                }

                case ROW.DEEPTHINK: {
                    res = await askStepWithBack(
                        `${BOLD}Add deep-thinking <thinking> instruction? (y/n):${RESET}`,
                        '',
                        'n'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.DEEPTHINK);
                        break;
                    }

                    const a = res.value.toLowerCase();
                    deepthinkInstruction = (a === 'y' || a === 'yes');
                    if (!deepthinkInstruction) {
                        // Reset the deep-think sub-state when disabled so a
                        // later re-enable starts from clean defaults.
                        deepthinkBudget = 4000;
                        deepthinkStrategy = 'auto';
                        deepthinkCustomStrategy = '';
                    }

                    currentRow = nextRow(ROW.DEEPTHINK);
                    break;
                }

                case ROW.DEEPTHINK_TOKENS: {
                    res = await askStepWithBack(
                        `${BOLD}Thinking tokens (1-6, or type a number):${RESET}`,
                        '',
                        '1'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.DEEPTHINK_TOKENS);
                        break;
                    }

                    const raw = (res.value || '').trim();

                    // Preset keys take priority.
                    const preset = DEEPTHINK_TOKEN_PRESETS.find(p => p.key === raw);
                    if (preset && preset.budget !== null) {
                        deepthinkBudget = preset.budget;
                        currentRow = nextRow(ROW.DEEPTHINK_TOKENS);
                        break;
                    }

                    // Custom budget path: either the user pressed "6" or
                    // they typed a raw number directly. Validate strictly.
                    if (preset && preset.budget === null || /^[\d.,\s]+$/.test(raw)) {
                        // If they typed a raw number, validate it directly.
                        let parsedBudget = null;

                        if (/^[\d.,\s]+$/.test(raw) && raw !== '') {
                            parsedBudget = parseCustomTokenBudget(raw);
                        }

                        if (parsedBudget === null) {
                            // Route to the multi-line editor for a clean
                            // custom entry, exactly like the USER REQUEST
                            // step collects its text.
                            const editRes = await openTextEditor(
                                String(deepthinkBudget),
                                'THINKING TOKEN BUDGET'
                            );

                            if (editRes.type === 'cancel') {
                                currentRow = ROW.DEEPTHINK_TOKENS;
                                break;
                            }

                            parsedBudget = parseCustomTokenBudget(editRes.value);
                        }

                        if (parsedBudget === null) {
                            console.log(`\n${RED}✗ Invalid token budget. Enter a positive whole number (e.g. 25000).${RESET}`);
                            currentRow = ROW.DEEPTHINK_TOKENS;
                            break;
                        }

                        deepthinkBudget = parsedBudget;
                        currentRow = nextRow(ROW.DEEPTHINK_TOKENS);
                        break;
                    }

                    // Nothing valid was entered - stay on this row.
                    console.log(`\n${RED}✗ Invalid choice. Pick 1-6 or type a positive number.${RESET}`);
                    currentRow = ROW.DEEPTHINK_TOKENS;
                    break;
                }

                case ROW.DEEPTHINK_STRATEGY: {
                    res = await askStepWithBack(
                        `${BOLD}Strategy (1-7):${RESET}`,
                        '',
                        '1'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.DEEPTHINK_STRATEGY);
                        break;
                    }

                    const key = (res.value || '').trim();
                    const preset = DEEPTHINK_STRATEGY_PRESETS.find(p => p.key === key);

                    if (!preset) {
                        console.log(`\n${RED}✗ Invalid choice. Pick a number 1-7.${RESET}`);
                        currentRow = ROW.DEEPTHINK_STRATEGY;
                        break;
                    }

                    deepthinkStrategy = preset.strategy;
                    if (deepthinkStrategy !== 'custom') {
                        // Leaving custom mode clears any previously typed
                        // custom strategy text so it cannot silently leak
                        // into a non-custom run.
                        deepthinkCustomStrategy = '';
                    }

                    currentRow = nextRow(ROW.DEEPTHINK_STRATEGY);
                    break;
                }

                case ROW.DEEPTHINK_CUSTOM: {
                    // Route into the multi-line text editor - EXACTLY the
                    // same collection step as the USER REQUEST row. This
                    // lets the user freely write the strategy the AI must
                    // follow inside <thinking>.
                    const editRes = await openTextEditor(
                        deepthinkCustomStrategy || '',
                        'CUSTOM THINKING STRATEGY'
                    );
                    if (editRes.type === 'cancel') {
                        currentRow = prevRow(ROW.DEEPTHINK_CUSTOM);
                        break;
                    }
                    deepthinkCustomStrategy = editRes.value;
                    currentRow = nextRow(ROW.DEEPTHINK_CUSTOM);
                    break;
                }

                case ROW.SPLIT: {
                    res = await askStepWithBack(
                        `${BOLD}Split struct.txt into multiple parts? (y/n):${RESET}`,
                        '',
                        'n'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.SPLIT);
                        break;
                    }

                    const a = res.value.toLowerCase();
                    splitEnabled = (a === 'y' || a === 'yes');
                    if (!splitEnabled) {
                        // Reset split sub-state when disabled.
                        splitMode = 'tokens';
                        splitTokensPerPart = 27000;
                        splitPartsCount = 5;
                    }

                    currentRow = nextRow(ROW.SPLIT);
                    break;
                }

                case ROW.SPLIT_MODE: {
                    res = await askStepWithBack(
                        `${BOLD}Split mode (1=tokens per part, 2=number of parts):${RESET}`,
                        '',
                        '1'
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.SPLIT_MODE);
                        break;
                    }

                    splitMode = (res.value === '2') ? 'parts' : 'tokens';
                    currentRow = nextRow(ROW.SPLIT_MODE);
                    break;
                }

                case ROW.SPLIT_TOKENS: {
                    // Live-estimate display updates on EVERY keystroke.
                    const estimateFn = (n) => {
                        const est = estimatedStructTokens();
                        const parts = Math.max(1, Math.ceil(est / Math.max(1, n)));
                        return `~${parts} part(s) @ ${formatNumber(n)} tokens each`;
                    };

                    res = await askNumericWithLiveEstimate(
                        `${BOLD}Tokens per part:${RESET}`,
                        String(splitTokensPerPart),
                        String(splitTokensPerPart),
                        estimateFn
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.SPLIT_TOKENS);
                        break;
                    }

                    const parsed = parseCustomTokenBudget(res.value);
                    if (parsed === null) {
                        console.log(`\n${RED}✗ Invalid value. Enter a positive whole number (e.g. 30000).${RESET}`);
                        currentRow = ROW.SPLIT_TOKENS;
                        break;
                    }

                    splitTokensPerPart = parsed;
                    currentRow = nextRow(ROW.SPLIT_TOKENS);
                    break;
                }

                case ROW.SPLIT_PARTS: {
                    const estimateFn = (n) => {
                        const est = estimatedStructTokens();
                        const perPart = Math.max(1, Math.ceil(est / Math.max(1, n)));
                        return `~${formatNumber(perPart)} tokens per part`;
                    };

                    res = await askNumericWithLiveEstimate(
                        `${BOLD}Number of parts:${RESET}`,
                        String(splitPartsCount),
                        String(splitPartsCount),
                        estimateFn
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.SPLIT_PARTS);
                        break;
                    }

                    const parsed = parseCustomTokenBudget(res.value);
                    if (parsed === null) {
                        console.log(`\n${RED}✗ Invalid value. Enter a positive whole number (e.g. 5).${RESET}`);
                        currentRow = ROW.SPLIT_PARTS;
                        break;
                    }

                    splitPartsCount = parsed;
                    currentRow = nextRow(ROW.SPLIT_PARTS);
                    break;
                }

                case ROW.SAVE: {
                    res = await askStepWithBack(
                        `${BOLD}Save session as (empty to skip):${RESET}`,
                        ''
                    );
                    if (res.type === 'back') {
                        currentRow = prevRow(ROW.SAVE);
                        break;
                    }
                    saveName = res.value;

                    // Now generate the struct file using the collected state.
                    console.log(`\n${GREEN}${BOLD}=== GENERATING STRUCT ===${RESET}\n`);

                    await generateStruct([...selectedFiles], 'struct.txt', {
                        includeInstructions,
                        userDemand,
                        outputFormat,
                        parsedFiles,
                        referenceOnlyFiles,
                        deepthinkInstruction,
                        deepthinkBudget,
                        deepthinkStrategy,
                        deepthinkCustomStrategy,
                        splitEnabled,
                        splitMode,
                        splitTokensPerPart,
                        splitPartsCount,
                    });

                    // Serialize only the parser SELECTIONS - the actual parsed
                    // content is regenerated from disk when the save is loaded,
                    // so edits made to the files afterwards are picked up.
                    const parsedState = {};
                    for (const [filePath, info] of parsedFiles.entries()) {
                        parsedState[filePath] = {
                            selection: info.selection || null,
                        };
                    }

                    if (saveName) {
                        await saveState({
                            version: 1,
                            files: [...selectedFiles],
                            includeInstructions,
                            userDemand,
                            outputFormat,
                            parsed: parsedState,
                            referenceOnly: [...referenceOnlyFiles],
                            deepthinkInstruction,
                            deepthinkBudget,
                            deepthinkStrategy,
                            deepthinkCustomStrategy,
                            splitEnabled,
                            splitMode,
                            splitTokensPerPart,
                            splitPartsCount,
                        }, saveName);
                    }

                    // Always update the fixed "last" state so
                    // `node Struct.js last` can resume this exact flow.
                    await saveLastState({
                        version: 1,
                        files: [...selectedFiles],
                        includeInstructions,
                        userDemand,
                        outputFormat,
                        parsed: parsedState,
                        referenceOnly: [...referenceOnlyFiles],
                        deepthinkInstruction,
                        deepthinkBudget,
                        deepthinkStrategy,
                        deepthinkCustomStrategy,
                        splitEnabled,
                        splitMode,
                        splitTokensPerPart,
                        splitPartsCount,
                        wizard: {
                            enabled: true,
                            lastRow: 'save',
                            parseChoice,
                            refChoice,
                        },
                    }, totalTokens);

                    generated = true;
                    break;
                }
            }
        }

        if (exitGenerate) {
            // Cascade back out of generate. The caller will restore the
            // correct key handler and re-render (browser or find results).
            return;
        }

        cleanupAndExit(0);
    }

    // ========================================================
    //  FIND-RESULTS view (scored + temperature slider)
    //
    //  Accepts an array of scored results:
    //     { path, score, hits, contentMatched }
    //
    //  The TEMPERATURE slider (0..10) acts like a volume knob for
    //  the minimum-similarity threshold:
    //     low  -> only strong filename matches are shown/selected
    //     mid  -> content hits join in (default)
    //     high -> weak fuzzy filename matches are revealed too
    //
    //  The selection mirrors the visible (above-threshold) set:
    //  raising temperature adds candidates; lowering it removes
    //  them. Individual toggles still work on top of that.
    //
    //  Keys:
    //    ↑/↓, PgUp/PgDn  -> navigate
    //    Space / Enter   -> toggle selection of file under cursor
    //    [ or -          -> decrease temperature (stricter)
    //    ] or + or =     -> increase temperature (looser)
    //    a               -> select all currently visible
    //    n               -> unselect all currently visible
    //    G               -> generate directly (defaults, no wizard)
    //    C               -> enter customize wizard
    //    P               -> generate asking only for USER REQUEST
    //                       (captured in the robust multi-line editor)
    //    B (or Esc)      -> return to the normal browser
    //    Ctrl+C          -> quit
    // ========================================================
    async function showFindResultsView(scoredResults) {
        process.stdin.setRawMode(true);
        process.stdin.resume();

        const MAX_TEMP = 10;
        let temperature = 5;   // balanced default
        let cursor = 0;
        let scrollOffset = 0;

        // Recompute the visible list + mirror selection to match.
        // Files above the threshold become selected; files below
        // the threshold get deselected. This gives the "volume-like"
        // progressive selection feel the user asked for.
        const recomputeVisible = async () => {
            const threshold = temperatureToThreshold(temperature, MAX_TEMP);
            const visible = scoredResults.filter(r => r.score >= threshold);
            const visibleSet = new Set(visible.map(r => r.path));

            for (const r of scoredResults) {
                const shouldBeSelected = visibleSet.has(r.path);
                const isSelected = selectedFiles.has(r.path);

                if (shouldBeSelected && !isSelected) {
                    await selectFile(r.path);
                } else if (!shouldBeSelected && isSelected) {
                    deselectFile(r.path);
                }
            }

            // Clamp cursor if the visible list shrank.
            if (cursor >= visible.length) {
                cursor = Math.max(0, visible.length - 1);
            }

            return visible;
        };

        const getMaxRows = () => {
            const rows = process.stdout.rows || 24;
            return Math.max(1, rows - 7);
        };

        const adjustScroll = (visibleLength) => {
            const max = getMaxRows();

            if (cursor < scrollOffset) scrollOffset = cursor;
            if (cursor >= scrollOffset + max) scrollOffset = cursor - max + 1;

            const maxScroll = Math.max(0, visibleLength - max);
            if (scrollOffset > maxScroll) scrollOffset = maxScroll;
            if (scrollOffset < 0) scrollOffset = 0;
        };

        // Volume-bar style temperature indicator.
        const buildVolumeBar = (value, max, width = 12) => {
            const filled = Math.max(0, Math.min(width, Math.round((value / max) * width)));
            const empty = width - filled;
            const fillColor = value < 3 ? RED : value < 7 ? YELLOW : GREEN;
            return `${fillColor}${'█'.repeat(filled)}${RESET}${'░'.repeat(empty)}`;
        };

        const renderFind = (visible) => {
            clearScreen();

            const max = getMaxRows();
            adjustScroll(visible.length);

            const slice = visible.slice(scrollOffset, scrollOffset + max);
            const selectedVisible = visible.filter(r => selectedFiles.has(r.path)).length;
            const threshold = temperatureToThreshold(temperature, MAX_TEMP);

            console.log(`${BOLD}${GREEN}=== FIND RESULTS ===${RESET}`);
            console.log(
                `${BOLD}Candidates: ${scoredResults.length} | Visible: ${visible.length} | Selected (visible): ${selectedVisible}${RESET}`
            );
            console.log(
                `${BOLD}Temperature:${RESET} ${buildVolumeBar(temperature, MAX_TEMP)} ` +
                `${BOLD}${temperature}/${MAX_TEMP}${RESET}  ` +
                `${MAGENTA}(min score: ${threshold})${RESET}`
            );
            console.log('─'.repeat(process.stdout.columns || 80));
            console.log(
                `${BOLD}Keys:${RESET} ↑/↓ move, PgUp/PgDn page, Space toggle, ` +
                `${YELLOW}[${RESET}/${YELLOW}]${RESET} temp, a all, n none, ` +
                `${GREEN}G${RESET} gen, ${YELLOW}C${RESET} customize, ${MAGENTA}P${RESET} request, ` +
                `${BLUE}I${RESET} imports, ${YELLOW}B${RESET} back`
            );
            console.log('─'.repeat(process.stdout.columns || 80));

            slice.forEach((item, index) => {
                const actualIndex = scrollOffset + index;
                const isSelected = selectedFiles.has(item.path);
                const prefix = isSelected ? `${GREEN}[✔]${RESET}` : '[ ]';
                const rel = path.relative(currentDirectory, item.path) || item.path;

                // [cN] = content match with N hits, [f] = filename-only fuzzy
                const tag = item.contentMatched
                    ? `${BLUE}c${String(item.hits).padStart(2, '0')}${RESET}`
                    : `${MAGENTA}f  ${RESET}`;
                const scoreStr = `${BOLD}${String(item.score).padStart(4, ' ')}${RESET}`;
                const line = `${prefix} ${scoreStr} [${tag}] ${rel}`;

                if (actualIndex === cursor) {
                    console.log(`${REVERSE}${line}${RESET}`);
                } else {
                    console.log(line);
                }
            });

            if (visible.length > max) {
                const page = Math.floor(scrollOffset / max) + 1;
                const totalPages = Math.ceil(visible.length / max);
                console.log(`─ ${BOLD}${page}${RESET}/${totalPages} ${visible.length} visible`);
            } else if (visible.length === 0) {
                console.log(`${YELLOW}(temperature too low - raise it with ] or +)${RESET}`);
            }
        };

        // Initial population of the visible list.
        //
        // The previous behaviour was to auto-select EVERY visible
        // result at the default temperature - which meant a find
        // immediately turned dozens of candidates into selected
        // files. That is noisy and easy to get wrong.
        //
        // The new default is to select ONLY the FIRST (top-scoring)
        // result of the search, so the user can review the list
        // and add the rest themselves (Space / a) - or raise the
        // temperature if they want the old auto-select-visible
        // behaviour back.
        let visible = scoredResults.filter(r => r.score >= temperatureToThreshold(temperature, MAX_TEMP));
        if (visible.length > 0) {
            await selectFile(visible[0].path);
        }

        return new Promise(resolve => {
            const onFindKeypress = async (key) => {
                // ---------- temperature controls ----------
                if (key === '[' || key === '-') {
                    if (temperature > 0) {
                        temperature--;
                        visible = await recomputeVisible();
                    }
                    renderFind(visible);
                    return;
                }

                if (key === ']' || key === '+' || key === '=') {
                    if (temperature < MAX_TEMP) {
                        temperature++;
                        visible = await recomputeVisible();
                    }
                    renderFind(visible);
                    return;
                }

                // ---------- navigation ----------
                if (key === '\u001b[A') {
                    if (cursor > 0) cursor--;
                    renderFind(visible);
                    return;
                }

                if (key === '\u001b[B') {
                    if (cursor < visible.length - 1) cursor++;
                    renderFind(visible);
                    return;
                }

                if (key === '\u001b[5~') {
                    cursor = Math.max(0, cursor - getMaxRows());
                    renderFind(visible);
                    return;
                }

                if (key === '\u001b[6~') {
                    cursor = Math.min(visible.length - 1, cursor + getMaxRows());
                    renderFind(visible);
                    return;
                }

                // ---------- toggle under cursor ----------
                if (key === ' ' || key === '\r' || key === '\n') {
                    const item = visible[cursor];
                    if (item) {
                        await toggleFile(item.path);
                    }
                    renderFind(visible);
                    return;
                }

                // ---------- bulk select/unselect (visible only) ----------
                if (key === 'a') {
                    for (const item of visible) {
                        if (!selectedFiles.has(item.path)) {
                            await selectFile(item.path);
                        }
                    }
                    renderFind(visible);
                    return;
                }

                if (key === 'n') {
                    for (const item of visible) {
                        deselectFile(item.path);
                    }
                    renderFind(visible);
                    return;
                }

                // ---------- generate (direct, default values) ----------
                if (key === 'g' || key === 'G') {
                    if (selectedFiles.size === 0) {
                        renderFind(visible);
                        return;
                    }

                    process.stdin.removeListener('data', onFindKeypress);
                    process.stdin.setRawMode(false);

                    console.log(`\n${GREEN}${BOLD}=== GENERATING STRUCT ===${RESET}\n`);
                    console.log(`Selected files:  ${selectedFiles.size}`);
                    console.log(`AI instructions: yes`);
                    console.log(`Output format:   Tagged replacements`);
                    console.log(`Parsing:         skipped (default)`);
                    console.log(`Reference-only:  none (default)\n`);

                    await generateStruct([...selectedFiles], 'struct.txt', {
                        includeInstructions: true,
                        userDemand: '',
                        outputFormat: 'tagged',
                        parsedFiles: new Map(),
                        referenceOnlyFiles: new Set(),
                    });

                    // Update fixed "last" state (find-results direct generation).
                    await saveLastState({
                        version: 1,
                        files: [...selectedFiles],
                        includeInstructions: true,
                        userDemand: '',
                        outputFormat: 'tagged',
                        parsed: {},
                        referenceOnly: [],
                        deepthinkInstruction: false,
                        deepthinkBudget: 4000,
                        deepthinkStrategy: 'auto',
                        deepthinkCustomStrategy: '',
                        splitEnabled: false,
                        splitMode: 'tokens',
                        splitTokensPerPart: 27000,
                        splitPartsCount: 5,
                    }, totalTokens);

                    cleanupAndExit(0);
                    return;
                }

                // ---------- customize (full wizard) ----------
                if (key === 'c' || key === 'C') {
                    if (selectedFiles.size === 0) {
                        renderFind(visible);
                        return;
                    }

                    process.stdin.removeListener('data', onFindKeypress);

                    // handleGenerate() exits the process on normal completion.
                    // If the user cascades all the way back from the first
                    // wizard row, it returns early so we hand control back to
                    // the caller, which restores the browser view.
                    await handleGenerate();

                    // Resolve so showFindResultsView returns; the caller
                    // (the `f` handler) re-attaches onKeypress and renders
                    // the file browser for us.
                    resolve();
                    return;
                }

                // ---------- generate with USER REQUEST only (P key) ----------
                if (key === 'p' || key === 'P') {
                    if (selectedFiles.size === 0) {
                        renderFind(visible);
                        return;
                    }

                    process.stdin.removeListener('data', onFindKeypress);

                    // Open the robust multi-line editor for the request,
                    // pre-filled with the last prompt (persists across
                    // cancel / re-open within this session). The editor
                    // manages raw mode itself and restores it on exit.
                    const editResult = await openTextEditor(lastPromptText, 'USER REQUEST');

                    if (editResult.type === 'cancel') {
                        // Persist whatever the user had typed so the
                        // next P press shows it again.
                        if (typeof editResult.value === 'string') {
                            lastPromptText = editResult.value;
                        }
                        process.stdin.on('data', onFindKeypress);
                        renderFind(visible);
                        return;
                    }

                    const userDemand = editResult.value;
                    lastPromptText = userDemand;

                    if (!userDemand || userDemand.trim() === '') {
                        console.log(`\n${YELLOW}Empty request - cancelling.${RESET}`);
                        process.stdin.on('data', onFindKeypress);
                        renderFind(visible);
                        return;
                    }

                    console.log(`\n${GREEN}${BOLD}=== GENERATING STRUCT ===${RESET}\n`);

                    await generateStruct([...selectedFiles], 'struct.txt', {
                        includeInstructions: true,
                        userDemand: userDemand.trim(),
                        outputFormat: 'tagged',
                        parsedFiles: new Map(),
                        referenceOnlyFiles: new Set(),
                    });

                    // Update fixed "last" state (find-results P generation -
                    // remember the prompt text for `node Struct.js last`).
                    await saveLastState({
                        version: 1,
                        files: [...selectedFiles],
                        includeInstructions: true,
                        userDemand: userDemand.trim(),
                        outputFormat: 'tagged',
                        parsed: {},
                        referenceOnly: [],
                        deepthinkInstruction: false,
                        deepthinkBudget: 4000,
                        deepthinkStrategy: 'auto',
                        deepthinkCustomStrategy: '',
                        splitEnabled: false,
                        splitMode: 'tokens',
                        splitTokensPerPart: 27000,
                        splitPartsCount: 5,
                        promptFlow: {
                            enabled: true,
                            lastPrompt: userDemand.trim(),
                        },
                    }, totalTokens);

                    cleanupAndExit(0);
                    return;
                }

                // ---------- select with imports for all selected files ----------
                if (key === 'I') {
                    if (selectedFiles.size === 0) {
                        renderFind(visible);
                        return;
                    }

                    process.stdin.removeListener('data', onFindKeypress);
                    process.stdin.setRawMode(false);

                    console.log(`\n${YELLOW}${BOLD}=== SELECT WITH IMPORTS (ALL SELECTED FILES) ===${RESET}`);
                    console.log(`Files selected: ${selectedFiles.size}`);
                    console.log(`Selects every file AND every file it imports (recursively).`);
                    console.log(`Depth 1 = direct imports only. Press Enter for default (1).`);
                    console.log(`Type "all" for the full import graph (unlimited depth).\n`);

                    const depthAnswer = await askQuestion('Import depth (default 1, or "all"):');

                    let maxDepth = 1;
                    const trimmedDepth = depthAnswer.trim().toLowerCase();

                    if (trimmedDepth === 'all') {
                        maxDepth = Infinity;
                    } else if (trimmedDepth !== '') {
                        const parsed = parseInt(trimmedDepth, 10);
                        if (!isNaN(parsed) && parsed >= 0) {
                            maxDepth = parsed;
                        }
                    }

                    const depthLabel = maxDepth === Infinity ? 'all' : String(maxDepth);
                    console.log(`\nCollecting imports for ${selectedFiles.size} file(s) (depth: ${depthLabel})...`);

                    let totalFound = 0;
                    let newlySelected = 0;
                    const filesToExpand = [...selectedFiles];

                    for (const filePath of filesToExpand) {
                        if (!isJavaScriptFile(filePath)) continue;

                        let importedFiles = [];
                        try {
                            importedFiles = await collectImportedFiles(filePath, maxDepth);
                        } catch (err) {
                            console.log(`${RED}Error collecting imports for ${path.basename(filePath)}: ${err.message}${RESET}`);
                            continue;
                        }

                        totalFound += importedFiles.length;

                        for (const importedFile of importedFiles) {
                            if (!selectedFiles.has(importedFile)) {
                                await selectFile(importedFile);
                                newlySelected++;
                            }
                        }
                    }

                    console.log(
                        `${GREEN}✓ Found ${totalFound} import file(s), ` +
                        `added ${newlySelected} new selection(s).${RESET}`
                    );
                    await askQuestion('Press Enter to return...');

                    process.stdin.setRawMode(true);
                    process.stdin.resume();
                    process.stdin.on('data', onFindKeypress);
                    renderFind(visible);
                    return;
                }

                // ---------- back to normal browser ----------
                if (key === 'b' || key === 'B' || key === '\u001b') {
                    process.stdin.removeListener('data', onFindKeypress);
                    resolve();
                    return;
                }

                if (key === '\u0003') {
                    cleanupAndExit(0);
                }
            };

            process.stdin.on('data', onFindKeypress);
            renderFind(visible);
        });
    }

    // ========================================================
    //  FLOW CONFIGURATION VIEW
    //
    //  Triggered by the `l` key from the main browser view.
    //
    //  This view is the L key's new single-page flow editor.
    //  The USER REQUEST (the PROMPT) is the BIG main focus at
    //  the top - it is rendered inside a bordered box and takes
    //  the largest visual area of the screen.
    //
    //  Below the prompt box, the WHOLE flow process is exposed
    //  as an easy-to-scan option list - every step that exists
    //  in the step-by-step wizard is present here so nothing is
    //  missing:
    //     - Add AI instructions
    //     - USER REQUEST (the big prompt box at the top)
    //     - Output format
    //     - Deep-thinking <thinking> block
    //     - Split into multiple parts
    //     - PARSE JS files with CodeParser (parse selection)
    //     - MARK files as reference-only (ref selection)
    //     - Selected files (sub-view: include/exclude with Space)
    //     - Generate struct now
    //
    //  Navigation:
    //    ↑/↓                 -> move between rows
    //    Enter on prompt     -> open the multi-line text editor
    //    Enter on ai/format/
    //          deepthink/
    //          split         -> toggle or cycle that option
    //    Enter on parse      -> toggle parse on/off
    //    Enter on parse-files-> open the parse-file sub-view
    //    Enter on ref        -> toggle reference-only on/off
    //    Enter on ref-files  -> open the reference-file sub-view
    //    Enter on files      -> enter file list sub-view
    //    Enter on generate   -> generate right now
    //    E                   -> edit the prompt (shortcut)
    //    F                   -> jump to the file list sub-view
    //    P                   -> parse selection shortcut
    //    R                   -> reference-only shortcut
    //    G                   -> generate right now (shortcut)
    //    B / Esc             -> back to the browser
    //    Ctrl+C              -> quit
    //
    //  Advanced tuning (custom deep-think budget, custom strategy,
    //  split-mode, exact tokens-per-part, save name, ...) is still
    //  available through the `C` wizard from the browser - the L
    //  view stays focused on the PROMPT and the everyday flow
    //  options including parse and reference-only selection.
    // ========================================================
    async function showSelectedFilesList(resumeState = null) {
        // Enter dedicated raw-mode view.
        process.stdin.removeListener('data', onKeypress);
        process.stdin.setRawMode(true);
        process.stdin.resume();

        // ------------------------------------------------------------
        //  FLOW CONFIGURATION STATE
        //  The PROMPT is the star of this view - it starts with the
        //  last typed prompt so cancelling / re-opening never loses
        //  text.
        // ------------------------------------------------------------
        let promptText = lastPromptText || '';
        let includeInstructions = true;
        let outputFormat = 'tagged';
        let deepthinkInstruction = false;
        let deepthinkBudget = 4000;
        let deepthinkStrategy = 'auto';
        let deepthinkCustomStrategy = '';
        let splitEnabled = !!structDefaultSplit;
        let splitMode = structDefaultSplit ? structDefaultSplit.splitMode : 'tokens';
        let splitTokensPerPart = structDefaultSplit ? structDefaultSplit.splitTokensPerPart : 27000;
        let splitPartsCount = structDefaultSplit ? structDefaultSplit.splitPartsCount : 5;

        // Restore from a resumed in-progress flow-view state (`-r`).
        if (resumeState) {
            if (typeof resumeState.promptText === 'string') promptText = resumeState.promptText;
            if (typeof resumeState.includeInstructions === 'boolean') includeInstructions = resumeState.includeInstructions;
            if (typeof resumeState.outputFormat === 'string') outputFormat = resumeState.outputFormat;
            if (typeof resumeState.deepthinkInstruction === 'boolean') deepthinkInstruction = resumeState.deepthinkInstruction;
            if (Number.isFinite(resumeState.deepthinkBudget) && resumeState.deepthinkBudget > 0) deepthinkBudget = resumeState.deepthinkBudget;
            if (typeof resumeState.deepthinkStrategy === 'string') deepthinkStrategy = resumeState.deepthinkStrategy;
            if (typeof resumeState.deepthinkCustomStrategy === 'string') deepthinkCustomStrategy = resumeState.deepthinkCustomStrategy;
            if (typeof resumeState.splitEnabled === 'boolean') splitEnabled = resumeState.splitEnabled;
            if (typeof resumeState.splitMode === 'string') splitMode = resumeState.splitMode;
            if (Number.isFinite(resumeState.splitTokensPerPart) && resumeState.splitTokensPerPart > 0) splitTokensPerPart = resumeState.splitTokensPerPart;
            if (Number.isFinite(resumeState.splitPartsCount) && resumeState.splitPartsCount > 0) splitPartsCount = resumeState.splitPartsCount;
        }

        // CodeParser parse state. Mirrors the wizard's parseChoice /
        // filesToParse pair, but lives at the flow-view level so the
        // parse-file sub-view can edit it directly.
        let jsFiles = [...selectedFiles].filter(isJavaScriptFile);
        let parseChoice = 'no';
        let filesToParse = [];

        // Recent generations cache for the L flow view (H key).
        let flowRecentGenerations = await loadRecentGenerations();

        // Reference-only state. Mirrors the wizard's refChoice /
        // filesToMarkRef pair.
        let refChoice = 'no';
        let filesToMarkRef = [];

        // Track what THIS view added so undo is clean when it toggles
        // off (or when files are re-picked).
        const sessionParsedFiles = new Set();
        const sessionRefFiles = new Set();

        // Preset the parse / ref selections from what is ALREADY
        // parsed / marked in the shared state, so entering the L view
        // shows the correct current state instead of resetting it.
        if (parsedFiles.size > 0) {
            parseChoice = 'yes';
            filesToParse = [...parsedFiles.keys()];
            for (const f of filesToParse) sessionParsedFiles.add(f);
        }
        if (referenceOnlyFiles.size > 0) {
            refChoice = 'yes';
            filesToMarkRef = [...referenceOnlyFiles];
            for (const f of filesToMarkRef) sessionRefFiles.add(f);
        }

        // Focused row. Order matters - it drives ↑/↓ navigation.
        // The prompt is ALWAYS the first row and the default focus.
        let focusedRow = 'prompt';
        // Restore the focused row when resuming from an in-progress flow view.
        if (resumeState && typeof resumeState.focusedRow === 'string') {
            const validFlowRows = ['prompt', 'ai', 'format', 'deepthink', 'split', 'split-mode', 'split-tokens', 'split-parts', 'parse', 'parse-files', 'ref', 'ref-files', 'files', 'generate'];
            if (validFlowRows.includes(resumeState.focusedRow)) {
                focusedRow = resumeState.focusedRow;
            }
        }

        // File list sub-view state (generic files list).
        let inFileList = false;
        let fileListSnapshot = [...selectedFiles].sort();
        let fileListCursor = 0;
        let fileListScrollOffset = 0;

        // Parse-file sub-view state (JS files available to parse).
        let inParseFileList = false;
        let parseFileListCursor = 0;
        let parseFileListScrollOffset = 0;

        // Reference-file sub-view state (all selected files).
        let inRefFileList = false;
        let refFileListSnapshot = [...selectedFiles].sort();
        let refFileListCursor = 0;
        let refFileListScrollOffset = 0;

        const getCols = () => Math.max(40, process.stdout.columns || 80);
        const getRows = () => process.stdout.rows || 24;

        // ------------------------------------------------------------
        //  Word-wrap helpers for the big prompt box.
        // ------------------------------------------------------------
        const wrapText = (text, width) => {
            if (width <= 0) return [text || ''];
            if (!text) return [''];
            const words = text.split(' ');
            const lines = [];
            let current = '';
            for (const word of words) {
                if (word === '') {
                    if (current) { lines.push(current); current = ''; }
                    else lines.push('');
                    continue;
                }
                const candidate = current ? current + ' ' + word : word;
                if (candidate.length <= width) {
                    current = candidate;
                } else {
                    if (current) lines.push(current);
                    if (word.length > width) {
                        let remaining = word;
                        while (remaining.length > width) {
                            lines.push(remaining.slice(0, width));
                            remaining = remaining.slice(width);
                        }
                        current = remaining;
                    } else {
                        current = word;
                    }
                }
            }
            if (current) lines.push(current);
            return lines.length > 0 ? lines : [''];
        };

        const wrapPrompt = (text, width) => {
            const result = [];
            const explicitLines = String(text == null ? '' : text).split('\n');
            for (const line of explicitLines) {
                if (line === '') result.push('');
                else result.push(...wrapText(line, width));
            }
            return result.length > 0 ? result : [''];
        };

        // ------------------------------------------------------------
        //  Row metadata - the whole flow at a glance.
        //
        //  Rows whose `visible()` returns false are skipped by
        //  navigation. The parse rows are only shown when there are
        //  JS files; the parse-files row only when parseChoice=yes;
        //  the ref-files row only when refChoice=yes. This matches
        //  the wizard's conditional row visibility exactly.
        // ------------------------------------------------------------
        const getRowsList = () => {
            const rows = ['prompt', 'ai', 'format', 'deepthink', 'split'];
            if (splitEnabled) {
                rows.push('split-mode');
                if (splitMode === 'tokens') rows.push('split-tokens');
                else rows.push('split-parts');
            }
            if (jsFiles.length > 0) {
                rows.push('parse');
                if (parseChoice === 'yes') rows.push('parse-files');
            }
            rows.push('ref');
            if (refChoice === 'yes') rows.push('ref-files');
            rows.push('files');
            rows.push('generate');
            return rows;
        };

        const rowLabel = (row) => {
            switch (row) {
                case 'prompt':      return 'USER REQUEST';
                case 'ai':          return 'Add AI instructions';
                case 'format':      return 'Output format';
                case 'deepthink':   return 'Deep-thinking <thinking> block';
                case 'split':       return 'Split struct into multiple parts';
                case 'split-mode':  return '  Split mode';
                case 'split-tokens': return '  Tokens per part';
                case 'split-parts': return '  Number of parts';
                case 'parse':       return 'Parse JS files with CodeParser';
                case 'parse-files': return '  Which files to parse';
                case 'ref':         return 'Mark files as reference-only';
                case 'ref-files':   return '  Which files are reference-only';
                case 'files':       return 'Selected files';
                case 'generate':    return 'GENERATE STRUCT NOW';
                default:            return '';
            }
        };

        const rowValue = (row) => {
            switch (row) {
                case 'prompt': {
                    if (!promptText || promptText.trim() === '') return '(empty - press Enter or E to type)';
                    const lines = promptText.split('\n');
                    const first = lines[0];
                    return lines.length > 1 ? `${first}  [+${lines.length - 1} more line(s)]` : first;
                }
                case 'ai':     return includeInstructions ? 'yes' : 'no';
                case 'format':
                    if (outputFormat === 'tagged') return 'Tagged replacements';
                    if (outputFormat === 'both') return 'Both (full + tagged)';
                    if (outputFormat === 'codeonly') return 'Full code only (no tags)';
                    return 'Full files';
                case 'deepthink':
                    if (!deepthinkInstruction) return 'no';
                    return `yes  (${formatNumber(deepthinkBudget)} tokens, strategy: ${deepthinkStrategy})`;
                case 'split':
                    if (!splitEnabled) return 'no';
                    if (splitMode === 'tokens') return `yes  (${formatNumber(splitTokensPerPart)} tokens/part)`;
                    return `yes  (${splitPartsCount} part(s))`;
                case 'split-mode':
                    return splitMode === 'parts' ? 'By number of parts' : 'By tokens per part';
                case 'split-tokens': {
                    const est = totalTokens + 5000;
                    const parts = Math.max(1, Math.ceil(est / Math.max(1, splitTokensPerPart)));
                    return `${formatNumber(splitTokensPerPart)} tok/part  (~${parts} part${parts === 1 ? '' : 's'})`;
                }
                case 'split-parts': {
                    const est = totalTokens + 5000;
                    const perPart = Math.max(1, Math.ceil(est / Math.max(1, splitPartsCount)));
                    return `${splitPartsCount} part${splitPartsCount === 1 ? '' : 's'}  (~${formatNumber(perPart)} tok each)`;
                }
                case 'parse':
                    if (jsFiles.length === 0) return '(no JS files selected)';
                    return parseChoice === 'yes' ? 'yes' : 'no';
                case 'parse-files': {
                    if (filesToParse.length === 0) return 'none';
                    return filesToParse.map(f => path.basename(f)).join(', ');
                }
                case 'ref':
                    return refChoice === 'yes' ? 'yes' : 'no';
                case 'ref-files': {
                    if (filesToMarkRef.length === 0) return 'none';
                    return filesToMarkRef.map(f => path.basename(f)).join(', ');
                }
                case 'files':
                    return `${selectedFiles.size} file(s)  |  ${formatNumber(totalTokens)} tokens`;
                case 'generate':
                    return '(press Enter to generate now)';
                default: return '';
            }
        };

        // ------------------------------------------------------------
        //  Renderers
        // ------------------------------------------------------------

        // The BIG prompt box - the main visual focus of the view.
        const renderPromptBox = (cols) => {
            const boxWidth = cols - 2;
            const innerWidth = Math.max(1, boxWidth - 4);

            // The prompt is given the LARGEST vertical share of the
            // screen - roughly the top third, but at least 4 rows.
            const maxVisible = Math.max(4, Math.min(wrappedPromptLineCountHint(), Math.floor(getRows() / 3)));

            const focused = focusedRow === 'prompt';
            const boxColor = focused ? `${BOLD}${YELLOW}` : `${RESET}`;
            const endColor = RESET;

            console.log(`${boxColor}╔${'═'.repeat(boxWidth - 2)}╗${endColor}`);

            if (!promptText || promptText.trim() === '') {
                const msg = '  (empty - press Enter or E to type your request)';
                console.log(`${boxColor}║${msg.padEnd(boxWidth - 2)}║${endColor}`);
                for (let i = 1; i < maxVisible; i++) {
                    console.log(`${boxColor}║${' '.repeat(boxWidth - 2)}║${endColor}`);
                }
            } else {
                const wrapped = wrapPrompt(promptText, innerWidth);
                const visibleLines = Math.max(0, maxVisible - 1);
                const shownLines = Math.min(wrapped.length, visibleLines);

                for (let i = 0; i < shownLines; i++) {
                    const line = wrapped[i] || '';
                    console.log(`${boxColor}║ ${line.padEnd(innerWidth)} ║${endColor}`);
                }

                if (wrapped.length > visibleLines) {
                    const more = ` ... ${wrapped.length - visibleLines} more line(s) ...`;
                    console.log(`${boxColor}║${more.padEnd(boxWidth - 2)}║${endColor}`);
                } else {
                    for (let i = shownLines; i < visibleLines; i++) {
                        console.log(`${boxColor}║ ${' '.repeat(innerWidth)} ║${endColor}`);
                    }
                }
            }

            console.log(`${boxColor}╚${'═'.repeat(boxWidth - 2)}╝${endColor}`);
        };

        // Provide a hint of how many wrapped lines the prompt would
        // have at the current width, so the box doesn't waste too
        // much vertical space on short prompts but also grows to
        // show more of longer prompts (up to the 1/3 screen cap).
        const wrappedPromptLineCountHint = () => {
            const cols = getCols();
            const innerWidth = Math.max(1, cols - 2 - 4);
            if (!promptText || promptText.trim() === '') return 4;
            const wrapped = wrapPrompt(promptText, innerWidth);
            return Math.max(4, Math.min(40, wrapped.length + 1));
        };

        // The main flow-configuration render.
        const saveFlowState = (currentFocus) => {
            const parsedState = {};
            for (const [fp, info] of parsedFiles.entries()) {
                parsedState[fp] = { selection: info.selection || null };
            }
            persistInProgress({
                version: 1,
                files: [...selectedFiles],
                includeInstructions,
                userDemand: promptText,
                outputFormat,
                parsed: parsedState,
                referenceOnly: [...referenceOnlyFiles],
                deepthinkInstruction,
                deepthinkBudget,
                deepthinkStrategy,
                deepthinkCustomStrategy,
                splitEnabled,
                splitMode,
                splitTokensPerPart,
                splitPartsCount,
                context: 'flow',
                flowViewResume: true,
                flowViewState: {
                    promptText,
                    includeInstructions,
                    outputFormat,
                    deepthinkInstruction,
                    deepthinkBudget,
                    deepthinkStrategy,
                    deepthinkCustomStrategy,
                    splitEnabled,
                    splitMode,
                    splitTokensPerPart,
                    splitPartsCount,
                    focusedRow: currentFocus,
                },
            });
        };

        const renderFlowConfig = () => {
            saveFlowState(focusedRow);
            clearScreen();
            const cols = getCols();

            console.log(`${BOLD}${GREEN}=== FLOW CONFIGURATION ===${RESET}`);
            console.log(`${BOLD}${BLUE}Main focus: USER REQUEST${RESET}  ${MAGENTA}(the entire flow at a glance)${RESET}`);
            console.log('─'.repeat(cols));

            // Big prompt box.
            renderPromptBox(cols);

            // Option rows.
            console.log('');
            console.log(`${BOLD}Flow options (↑/↓ navigate, Enter to edit/toggle):${RESET}`);

            const rowList = getRowsList();
            for (const row of rowList) {
                if (row === 'prompt') continue; // rendered above as the box

                const isFocused = focusedRow === row;
                const label = rowLabel(row);
                const value = rowValue(row);

                let bullet;
                if (row === 'ai') bullet = includeInstructions ? '✔' : '·';
                else if (row === 'format') bullet = '·';
                else if (row === 'deepthink') bullet = deepthinkInstruction ? '✔' : '·';
                else if (row === 'split') bullet = splitEnabled ? '✔' : '·';
                else if (row === 'split-mode') bullet = '·';
                else if (row === 'split-tokens') bullet = '·';
                else if (row === 'split-parts') bullet = '·';
                else if (row === 'parse') bullet = parseChoice === 'yes' ? '✔' : '·';
                else if (row === 'parse-files') bullet = '·';
                else if (row === 'ref') bullet = refChoice === 'yes' ? '✔' : '·';
                else if (row === 'ref-files') bullet = '·';
                else if (row === 'files') bullet = '·';
                else if (row === 'generate') bullet = '▶';
                else bullet = '·';

                let line;
                if (row === 'generate') {
                    line = `  ${GREEN}${BOLD}${bullet} ${label}${RESET}  ${value}`;
                } else {
                    line = `  [${bullet}] ${label}: ${BOLD}${value}${RESET}`;
                }

                if (isFocused) {
                    console.log(`${REVERSE}${line}${RESET}`);
                } else {
                    console.log(line);
                }
            }

            console.log('');
            console.log('─'.repeat(cols));
            console.log(`${BOLD}Selection:${RESET} ${selectedFiles.size} file(s) | ${formatNumber(totalTokens)} tokens`);

            if (parsedFiles.size > 0) {
                console.log(`${MAGENTA}${parsedFiles.size} file(s) will be PARSED (filtered content).${RESET}`);
            }
            if (referenceOnlyFiles.size > 0) {
                console.log(`${YELLOW}${referenceOnlyFiles.size} file(s) marked REFERENCE-ONLY (do not modify).${RESET}`);
            }

            if (flowRecentGenerations.length > 0) {
                const latest = flowRecentGenerations[0];
                console.log(`${MAGENTA}⏱  Recent generations: ${flowRecentGenerations.length} (latest ${formatRelativeTime(latest.savedAt)}) - press H to load${RESET}`);
            }
            console.log(
                `${BOLD}Keys:${RESET} ↑/↓ navigate | Enter edit | ` +
                `${MAGENTA}E${RESET} edit prompt | ${MAGENTA}P${RESET} parse | ${MAGENTA}R${RESET} ref | ` +
                `${MAGENTA}F${RESET} files | ${MAGENTA}H${RESET} recent | ${GREEN}G${RESET} generate | ${BLUE}B/Esc${RESET} back`
            );
        };

        // The generic file-list sub-view (Space toggles, I imports,
        // Enter/Esc back). This is the SAME behaviour as the old
        // selected-files view - toggling here calls the SAME
        // selectFile/deselectFile helpers used everywhere else.
        const renderFileList = () => {
            saveFlowState(focusedRow);
            clearScreen();
            const cols = getCols();
            const maxRows = Math.max(3, getRows() - 8);

            fileListSnapshot = [...selectedFiles].sort();

            if (fileListCursor >= fileListSnapshot.length) {
                fileListCursor = Math.max(0, fileListSnapshot.length - 1);
            }
            if (fileListCursor < fileListScrollOffset) fileListScrollOffset = fileListCursor;
            if (fileListCursor >= fileListScrollOffset + maxRows) fileListScrollOffset = fileListCursor - maxRows + 1;
            const maxScroll = Math.max(0, fileListSnapshot.length - maxRows);
            if (fileListScrollOffset > maxScroll) fileListScrollOffset = maxScroll;
            if (fileListScrollOffset < 0) fileListScrollOffset = 0;

            console.log(`${BOLD}${GREEN}=== SELECTED FILES ===${RESET}`);
            console.log(`${BOLD}${BLUE}Base directory:${RESET} ${YELLOW}${currentDirectory}${RESET}`);
            console.log(`${BOLD}Files: ${fileListSnapshot.length} | Tokens: ${formatNumber(totalTokens)}${RESET}`);
            if (parsedFiles.size > 0) {
                console.log(`${MAGENTA}${parsedFiles.size} file(s) will be PARSED (filtered).${RESET}`);
            }
            if (referenceOnlyFiles.size > 0) {
                console.log(`${YELLOW}${referenceOnlyFiles.size} file(s) marked REFERENCE-ONLY.${RESET}`);
            }
            console.log('─'.repeat(cols));
            console.log(`${BOLD}Keys:${RESET} ↑/↓ navigate | PgUp/PgDn page | ${RED}Space${RESET} toggle | ${BLUE}I${RESET} imports | ${GREEN}Enter/Esc${RESET} back`);
            console.log('─'.repeat(cols));

            if (fileListSnapshot.length === 0) {
                console.log(`${YELLOW}(no files selected - return with Esc and select some files)${RESET}`);
            } else {
                const slice = fileListSnapshot.slice(fileListScrollOffset, fileListScrollOffset + maxRows);
                slice.forEach((file, index) => {
                    const actualIdx = fileListScrollOffset + index;
                    const isSelected = selectedFiles.has(file);
                    const prefix = isSelected ? `${GREEN}[✔]${RESET}` : `${RED}[✗]${RESET}`;

                    let tag = '';
                    if (parsedFiles.has(file)) {
                        tag = ` ${MAGENTA}[PARSED]${RESET}`;
                    } else if (referenceOnlyFiles.has(file)) {
                        tag = ` ${YELLOW}[REF-ONLY]${RESET}`;
                    }

                    const tokenCount = selectedTokenCounts.get(file) || 0;
                    const tokenStr = isSelected
                        ? `${BOLD}(${formatNumber(tokenCount)} tok)${RESET}`
                        : `${MAGENTA}(excluded)${RESET}`;
                    const number = String(actualIdx + 1).padStart(3, ' ');
                    const line = `${prefix} ${number}. ${file} ${tokenStr}${tag}`;

                    if (actualIdx === fileListCursor) {
                        console.log(`${REVERSE}${line}${RESET}`);
                    } else {
                        console.log(line);
                    }

                    if (structPathMask.has(file)) {
                        console.log(`        ${YELLOW}↳ path in struct:${RESET} ${GREEN}${structPathMask.get(file)}${RESET} ${MAGENTA}(masked - tokens/content from the original file)${RESET}`);
                    }
                });

                if (fileListSnapshot.length > maxRows) {
                    const page = Math.floor(fileListScrollOffset / maxRows) + 1;
                    const totalPages = Math.ceil(fileListSnapshot.length / maxRows);
                    console.log(`─ ${BOLD}${page}${RESET}/${totalPages} ${fileListSnapshot.length} items`);
                }
            }
        };

        // The parse-file sub-view - list of JavaScript files available
        // to be parsed. Enter on a row invokes the SAME runParserMenu()
        // the wizard uses, so the resulting state is identical.
        const renderParseFileList = () => {
            saveFlowState(focusedRow);
            clearScreen();
            const cols = getCols();
            const maxRows = Math.max(3, getRows() - 8);

            if (parseFileListCursor >= jsFiles.length) {
                parseFileListCursor = Math.max(0, jsFiles.length - 1);
            }
            if (parseFileListCursor < parseFileListScrollOffset) parseFileListScrollOffset = parseFileListCursor;
            if (parseFileListCursor >= parseFileListScrollOffset + maxRows) parseFileListScrollOffset = parseFileListCursor - maxRows + 1;
            const maxScroll = Math.max(0, jsFiles.length - maxRows);
            if (parseFileListScrollOffset > maxScroll) parseFileListScrollOffset = maxScroll;
            if (parseFileListScrollOffset < 0) parseFileListScrollOffset = 0;

            console.log(`${BOLD}${GREEN}=== PARSE JS FILES WITH CODEPARSER ===${RESET}`);
            console.log(`${BOLD}${BLUE}JavaScript files available for parsing: ${jsFiles.length}${RESET}`);
            console.log(`${BOLD}${MAGENTA}Already parsed: ${parsedFiles.size}${RESET}`);
            console.log('─'.repeat(cols));
            console.log(`${BOLD}Keys:${RESET} ↑/↓ navigate | PgUp/PgDn page | ${GREEN}Enter${RESET} parse this file | ${YELLOW}X${RESET} un-parse | ${BLUE}Esc${RESET} back`);
            console.log('─'.repeat(cols));

            if (jsFiles.length === 0) {
                console.log(`${YELLOW}(no JavaScript files in the current selection - return with Esc and add some)${RESET}`);
            } else {
                const slice = jsFiles.slice(parseFileListScrollOffset, parseFileListScrollOffset + maxRows);
                slice.forEach((file, index) => {
                    const actualIdx = parseFileListScrollOffset + index;
                    const isParsed = parsedFiles.has(file);
                    const prefix = isParsed ? `${MAGENTA}[🔍]${RESET}` : `${GREEN}[✔]${RESET}`;
                    const tag = isParsed ? `  ${MAGENTA}(already parsed)${RESET}` : '';
                    const number = String(actualIdx + 1).padStart(3, ' ');
                    const line = `${prefix} ${number}. ${file}${tag}`;

                    if (actualIdx === parseFileListCursor) {
                        console.log(`${REVERSE}${line}${RESET}`);
                    } else {
                        console.log(line);
                    }
                });

                if (jsFiles.length > maxRows) {
                    const page = Math.floor(parseFileListScrollOffset / maxRows) + 1;
                    const totalPages = Math.ceil(jsFiles.length / maxRows);
                    console.log(`─ ${BOLD}${page}${RESET}/${totalPages} ${jsFiles.length} items`);
                }
            }
        };

        // The reference-file sub-view - list of every selected file.
        // Enter on a row toggles its reference-only mark using the
        // SAME referenceOnlyFiles set the wizard uses.
        const renderRefFileList = () => {
            saveFlowState(focusedRow);
            clearScreen();
            const cols = getCols();
            const maxRows = Math.max(3, getRows() - 8);

            refFileListSnapshot = [...selectedFiles].sort();

            if (refFileListCursor >= refFileListSnapshot.length) {
                refFileListCursor = Math.max(0, refFileListSnapshot.length - 1);
            }
            if (refFileListCursor < refFileListScrollOffset) refFileListScrollOffset = refFileListCursor;
            if (refFileListCursor >= refFileListScrollOffset + maxRows) refFileListScrollOffset = refFileListCursor - maxRows + 1;
            const maxScroll = Math.max(0, refFileListSnapshot.length - maxRows);
            if (refFileListScrollOffset > maxScroll) refFileListScrollOffset = maxScroll;
            if (refFileListScrollOffset < 0) refFileListScrollOffset = 0;

            console.log(`${BOLD}${GREEN}=== MARK FILES AS REFERENCE-ONLY ===${RESET}`);
            console.log(`${BOLD}${BLUE}Selected files: ${refFileListSnapshot.length}${RESET}`);
            console.log(`${BOLD}${YELLOW}Currently marked reference-only: ${referenceOnlyFiles.size}${RESET}`);
            console.log('─'.repeat(cols));
            console.log(`${BOLD}Keys:${RESET} ↑/↓ navigate | PgUp/PgDn page | ${RED}Space${RESET} toggle ref-only | ${GREEN}A${RESET} mark all | ${GREEN}N${RESET} clear all | ${BLUE}Esc${RESET} back`);
            console.log('─'.repeat(cols));

            if (refFileListSnapshot.length === 0) {
                console.log(`${YELLOW}(no files selected - return with Esc and select some files)${RESET}`);
            } else {
                const slice = refFileListSnapshot.slice(refFileListScrollOffset, refFileListScrollOffset + maxRows);
                slice.forEach((file, index) => {
                    const actualIdx = refFileListScrollOffset + index;
                    const isRef = referenceOnlyFiles.has(file);
                    const prefix = isRef ? `${YELLOW}[ℹ️]${RESET}` : '[ ]';

                    let extraTag = '';
                    if (parsedFiles.has(file)) {
                        extraTag = ` ${MAGENTA}[PARSED]${RESET}`;
                    }

                    const number = String(actualIdx + 1).padStart(3, ' ');
                    const line = `${prefix} ${number}. ${file}${extraTag}`;

                    if (actualIdx === refFileListCursor) {
                        console.log(`${REVERSE}${line}${RESET}`);
                    } else {
                        console.log(line);
                    }
                });

                if (refFileListSnapshot.length > maxRows) {
                    const page = Math.floor(refFileListScrollOffset / maxRows) + 1;
                    const totalPages = Math.ceil(refFileListSnapshot.length / maxRows);
                    console.log(`─ ${BOLD}${page}${RESET}/${totalPages} ${refFileListSnapshot.length} items`);
                }
            }
        };

        // ------------------------------------------------------------
        //  Parse ONE file via the shared runParserMenu() and store
        //  the result in the shared parsedFiles map (with the token
        //  count update identical to the wizard).
        // ------------------------------------------------------------
        const parseOneFile = async (filePath) => {
            // Skip if already parsed in THIS session (matches wizard).
            if (sessionParsedFiles.has(filePath) && parsedFiles.has(filePath)) {
                return;
            }

            console.log(`\n${YELLOW}${'='.repeat(50)}${RESET}`);
            console.log(`${YELLOW}=== Parsing: ${path.basename(filePath)} ===${RESET}`);
            console.log(`${YELLOW}${'='.repeat(50)}${RESET}`);

            const parseResult = await runParserMenu(filePath);

            if (parseResult) {
                const originalContent = await fs.readFile(filePath, 'utf8');
                parsedFiles.set(filePath, {
                    parsedContent: parseResult.content,
                    originalSize: originalContent.length,
                    parsedSize: parseResult.content.length,
                    stats: parseResult.stats,
                    notes: parseResult.notes,
                    validation: parseResult.validation,
                    selection: parseResult.selection,
                });
                sessionParsedFiles.add(filePath);

                // Update the selected token count so the browser header,
                // selected-files view and the wizard previews reflect
                // the PARSED (filtered) size instead of the original
                // on-disk size - IDENTICAL to the wizard behaviour.
                const parsedTokenCount = Math.max(1, Math.round(parseResult.content.length / 4));
                const previousTokenCount = selectedTokenCounts.get(filePath) || 0;
                selectedTokenCounts.set(filePath, parsedTokenCount);
                totalTokens += (parsedTokenCount - previousTokenCount);

                // Keep filesToParse in sync so the row summary is right.
                if (!filesToParse.includes(filePath)) filesToParse.push(filePath);

                console.log(`\n${GREEN}✓ ${path.basename(filePath)} parsed successfully${RESET}`);
            }
        };

        // Un-parse one file (restore original token count).
        const unparseOneFile = (filePath) => {
            const info = parsedFiles.get(filePath);
            parsedFiles.delete(filePath);
            sessionParsedFiles.delete(filePath);
            filesToParse = filesToParse.filter(f => f !== filePath);

            if (info && Number.isFinite(info.originalSize) && info.originalSize > 0) {
                const originalTokenCount = Math.max(1, Math.round(info.originalSize / 4));
                const currentTokenCount = selectedTokenCounts.get(filePath) || 0;
                selectedTokenCounts.set(filePath, originalTokenCount);
                totalTokens += (originalTokenCount - currentTokenCount);
            }

            if (parsedFiles.size === 0) {
                parseChoice = 'no';
                filesToParse = [];
            }
        };

        // Forward declaration so runGenerateFromFlow can detach the
        // active flow key listener before starting generation. The
        // actual handler is assigned inside the Promise below.
        let onFlowKey;

        // ------------------------------------------------------------
        //  Generate from the flow view (the exact same options the
        //  wizard would produce, using the values currently shown).
        // ------------------------------------------------------------
        const runGenerateFromFlow = async () => {
            if (selectedFiles.size === 0) {
                console.log(`\n${YELLOW}No files selected - nothing to generate.${RESET}`);
                await new Promise(r => setTimeout(r, 800));
                renderFlowConfig();
                return;
            }

            process.stdin.removeListener('data', onFlowKey);
            process.stdin.setRawMode(false);

            console.log(`\n${GREEN}${BOLD}=== GENERATING STRUCT ===${RESET}\n`);
            console.log(`Selected files:  ${selectedFiles.size}`);
            console.log(`AI instructions: ${includeInstructions ? 'yes' : 'no'}`);
            console.log(`Output format:   ${outputFormat}`);
            console.log(`Deep-thinking:   ${deepthinkInstruction ? 'yes' : 'no'}`);
            console.log(`Split:           ${splitEnabled ? 'yes' : 'no'}`);
            console.log(`Parsed files:    ${parsedFiles.size}`);
            console.log(`Reference-only:  ${referenceOnlyFiles.size}\n`);

            await generateStruct([...selectedFiles], 'struct.txt', {
                includeInstructions,
                userDemand: promptText.trim(),
                outputFormat,
                parsedFiles,
                referenceOnlyFiles,
                deepthinkInstruction,
                deepthinkBudget,
                deepthinkStrategy,
                deepthinkCustomStrategy,
                splitEnabled,
                splitMode,
                splitTokensPerPart,
                splitPartsCount,
            });

            // Serialize only the parser SELECTIONS - the actual parsed
            // content is regenerated from disk when the save is loaded.
            const parsedState = {};
            for (const [filePath, info] of parsedFiles.entries()) {
                parsedState[filePath] = { selection: info.selection || null };
            }

            await saveLastState({
                version: 1,
                files: [...selectedFiles],
                includeInstructions,
                userDemand: promptText.trim(),
                outputFormat,
                parsed: parsedState,
                referenceOnly: [...referenceOnlyFiles],
                deepthinkInstruction,
                deepthinkBudget,
                deepthinkStrategy,
                deepthinkCustomStrategy,
                splitEnabled,
                splitMode,
                splitTokensPerPart,
                splitPartsCount,
            }, totalTokens);

            // Remember the prompt across invocations.
            if (promptText) lastPromptText = promptText;

            cleanupAndExit(0);
        };

        // ------------------------------------------------------------
        //  Key handlers
        // ------------------------------------------------------------
        return new Promise(resolve => {
            // --- Generic file list sub-view key handler ---
            const onFileListKey = async (key) => {
                const maxRows = Math.max(3, getRows() - 8);

                if (key === '\u001b[A') {
                    if (fileListCursor > 0) fileListCursor--;
                    renderFileList();
                    return;
                }
                if (key === '\u001b[B') {
                    if (fileListCursor < fileListSnapshot.length - 1) fileListCursor++;
                    renderFileList();
                    return;
                }
                if (key === '\u001b[5~') {
                    fileListCursor = Math.max(0, fileListCursor - maxRows);
                    renderFileList();
                    return;
                }
                if (key === '\u001b[6~') {
                    fileListCursor = Math.min(fileListSnapshot.length - 1, fileListCursor + maxRows);
                    renderFileList();
                    return;
                }

                if (key === ' ') {
                    const file = fileListSnapshot[fileListCursor];
                    if (file) {
                        if (selectedFiles.has(file)) deselectFile(file);
                        else await selectFile(file);
                    }
                    renderFileList();
                    return;
                }

                if (key === 'I') {
                    if (selectedFiles.size === 0) {
                        renderFileList();
                        return;
                    }

                    process.stdin.removeListener('data', onFileListKey);
                    process.stdin.setRawMode(false);

                    console.log(`\n${YELLOW}=== SELECT WITH IMPORTS (ALL SELECTED FILES) ===${RESET}`);
                    const depthAnswer = await askQuestion('Import depth (default 1, or "all"):');

                    let maxDepth = 1;
                    const trimmedDepth = depthAnswer.trim().toLowerCase();
                    if (trimmedDepth === 'all') {
                        maxDepth = Infinity;
                    } else if (trimmedDepth !== '') {
                        const p = parseInt(trimmedDepth, 10);
                        if (!isNaN(p) && p >= 0) maxDepth = p;
                    }

                    const filesToExpand = [...selectedFiles];
                    let totalFound = 0;
                    let newlySelected = 0;

                    for (const filePath of filesToExpand) {
                        if (!isJavaScriptFile(filePath)) continue;
                        try {
                            const importedFiles = await collectImportedFiles(filePath, maxDepth);
                            totalFound += importedFiles.length;
                            for (const f of importedFiles) {
                                if (!selectedFiles.has(f)) {
                                    await selectFile(f);
                                    newlySelected++;
                                }
                            }
                        } catch (err) {
                            console.log(`${RED}Error: ${err.message}${RESET}`);
                        }
                    }

                    console.log(`${GREEN}✓ Found ${totalFound} import file(s), added ${newlySelected} new selection(s).${RESET}`);
                    await askQuestion('Press Enter to return...');

                    process.stdin.setRawMode(true);
                    process.stdin.resume();
                    process.stdin.on('data', onFileListKey);
                    renderFileList();
                    return;
                }

                if (
                    key === '\r' || key === '\n' || key === '\u001b' ||
                    key === 'b' || key === 'B' ||
                    key === 'q' || key === 'Q' ||
                    key === 'l' || key === 'L'
                ) {
                    inFileList = false;
                    process.stdin.removeListener('data', onFileListKey);
                    process.stdin.on('data', onFlowKey);
                    focusedRow = 'files';
                    renderFlowConfig();
                    return;
                }

                if (key === '\u0003') {
                    cleanupAndExit(0);
                }
            };

            // --- Parse-file sub-view key handler ---
            const onParseFileListKey = async (key) => {
                const maxRows = Math.max(3, getRows() - 8);

                if (key === '\u001b[A') {
                    if (parseFileListCursor > 0) parseFileListCursor--;
                    renderParseFileList();
                    return;
                }
                if (key === '\u001b[B') {
                    if (parseFileListCursor < jsFiles.length - 1) parseFileListCursor++;
                    renderParseFileList();
                    return;
                }
                if (key === '\u001b[5~') {
                    parseFileListCursor = Math.max(0, parseFileListCursor - maxRows);
                    renderParseFileList();
                    return;
                }
                if (key === '\u001b[6~') {
                    parseFileListCursor = Math.min(jsFiles.length - 1, parseFileListCursor + maxRows);
                    renderParseFileList();
                    return;
                }

                if (key === '\r' || key === '\n') {
                    const file = jsFiles[parseFileListCursor];
                    if (file) {
                        process.stdin.removeListener('data', onParseFileListKey);
                        process.stdin.setRawMode(false);

                        await parseOneFile(file);

                        await askQuestion('Press Enter to return...');
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onParseFileListKey);
                        renderParseFileList();
                    }
                    return;
                }

                if (key === 'x' || key === 'X') {
                    const file = jsFiles[parseFileListCursor];
                    if (file && parsedFiles.has(file)) {
                        unparseOneFile(file);
                        renderParseFileList();
                    }
                    return;
                }

                if (key === '\u001b' || key === 'b' || key === 'B' || key === 'q' || key === 'Q') {
                    inParseFileList = false;
                    process.stdin.removeListener('data', onParseFileListKey);
                    process.stdin.on('data', onFlowKey);
                    focusedRow = 'parse-files';
                    renderFlowConfig();
                    return;
                }

                if (key === '\u0003') {
                    cleanupAndExit(0);
                }
            };

            // --- Reference-file sub-view key handler ---
            const onRefFileListKey = async (key) => {
                const maxRows = Math.max(3, getRows() - 8);

                if (key === '\u001b[A') {
                    if (refFileListCursor > 0) refFileListCursor--;
                    renderRefFileList();
                    return;
                }
                if (key === '\u001b[B') {
                    if (refFileListCursor < refFileListSnapshot.length - 1) refFileListCursor++;
                    renderRefFileList();
                    return;
                }
                if (key === '\u001b[5~') {
                    refFileListCursor = Math.max(0, refFileListCursor - maxRows);
                    renderRefFileList();
                    return;
                }
                if (key === '\u001b[6~') {
                    refFileListCursor = Math.min(refFileListSnapshot.length - 1, refFileListCursor + maxRows);
                    renderRefFileList();
                    return;
                }

                if (key === ' ') {
                    const file = refFileListSnapshot[refFileListCursor];
                    if (file) {
                        if (referenceOnlyFiles.has(file)) {
                            referenceOnlyFiles.delete(file);
                            sessionRefFiles.delete(file);
                            filesToMarkRef = filesToMarkRef.filter(f => f !== file);
                        } else {
                            referenceOnlyFiles.add(file);
                            sessionRefFiles.add(file);
                            if (!filesToMarkRef.includes(file)) filesToMarkRef.push(file);
                        }
                        if (referenceOnlyFiles.size === 0) {
                            refChoice = 'no';
                            filesToMarkRef = [];
                        }
                    }
                    renderRefFileList();
                    return;
                }

                if (key === 'a' || key === 'A') {
                    for (const file of refFileListSnapshot) {
                        if (!referenceOnlyFiles.has(file)) {
                            referenceOnlyFiles.add(file);
                            sessionRefFiles.add(file);
                            if (!filesToMarkRef.includes(file)) filesToMarkRef.push(file);
                        }
                    }
                    if (filesToMarkRef.length > 0) refChoice = 'yes';
                    renderRefFileList();
                    return;
                }

                if (key === 'n' || key === 'N') {
                    for (const file of refFileListSnapshot) {
                        referenceOnlyFiles.delete(file);
                        sessionRefFiles.delete(file);
                    }
                    filesToMarkRef = [];
                    refChoice = 'no';
                    renderRefFileList();
                    return;
                }

                if (key === '\r' || key === '\n' || key === '\u001b' || key === 'b' || key === 'B' || key === 'q' || key === 'Q') {
                    inRefFileList = false;
                    process.stdin.removeListener('data', onRefFileListKey);
                    process.stdin.on('data', onFlowKey);
                    focusedRow = 'ref-files';
                    renderFlowConfig();
                    return;
                }

                if (key === '\u0003') {
                    cleanupAndExit(0);
                }
            };

            // --- Main flow-config key handler ---
            onFlowKey = async (key) => {
                const rowList = getRowsList();
                const currentIdx = rowList.indexOf(focusedRow);

                // ---------- Navigation ----------
                if (key === '\u001b[A') {
                    if (currentIdx > 0) focusedRow = rowList[currentIdx - 1];
                    renderFlowConfig();
                    return;
                }
                if (key === '\u001b[B') {
                    if (currentIdx < rowList.length - 1) focusedRow = rowList[currentIdx + 1];
                    renderFlowConfig();
                    return;
                }

                // ---------- Enter: activate the focused row ----------
                if (key === '\r' || key === '\n') {
                    if (focusedRow === 'prompt') {
                        process.stdin.removeListener('data', onFlowKey);
                        const editResult = await openTextEditor(promptText, 'USER REQUEST');
                        if (editResult.type === 'save' || typeof editResult.value === 'string') {
                            promptText = editResult.value;
                            lastPromptText = promptText;
                        }
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onFlowKey);
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'ai') {
                        includeInstructions = !includeInstructions;
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'format') {
                        if (outputFormat === 'tagged') outputFormat = 'full';
                        else if (outputFormat === 'full') outputFormat = 'both';
                        else if (outputFormat === 'both') outputFormat = 'codeonly';
                        else outputFormat = 'tagged';
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'deepthink') {
                        deepthinkInstruction = !deepthinkInstruction;
                        if (!deepthinkInstruction) {
                            deepthinkBudget = 4000;
                            deepthinkStrategy = 'auto';
                            deepthinkCustomStrategy = '';
                        }
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'split') {
                        splitEnabled = !splitEnabled;
                        if (!splitEnabled) {
                            splitMode = 'tokens';
                            splitTokensPerPart = 27000;
                            splitPartsCount = 5;
                        }
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'split-mode') {
                        splitMode = splitMode === 'parts' ? 'tokens' : 'parts';
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'split-tokens') {
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.setRawMode(false);
                        const ans = await askQuestion(`Tokens per part (current ${formatNumber(splitTokensPerPart)}, empty to keep):`);
                        if (ans && ans.trim() !== '') {
                            const parsed = parseCustomTokenBudget(ans.trim());
                            if (parsed !== null) {
                                splitTokensPerPart = parsed;
                            } else {
                                console.log(`${RED}Invalid value - keeping ${formatNumber(splitTokensPerPart)}.${RESET}`);
                                await askQuestion('Press Enter to return...');
                            }
                        }
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onFlowKey);
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'split-parts') {
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.setRawMode(false);
                        const ans = await askQuestion(`Number of parts (current ${splitPartsCount}, empty to keep):`);
                        if (ans && ans.trim() !== '') {
                            const parsed = parseCustomTokenBudget(ans.trim());
                            if (parsed !== null) {
                                splitPartsCount = parsed;
                            } else {
                                console.log(`${RED}Invalid value - keeping ${splitPartsCount}.${RESET}`);
                                await askQuestion('Press Enter to return...');
                            }
                        }
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onFlowKey);
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'parse') {
                        // Toggle the whole parse step on/off. Turning it
                        // off clears all parsed files (matching the wizard
                        // where parseChoice=no -> no parsed files).
                        if (parseChoice === 'yes') {
                            // Un-parse every file this view parsed.
                            for (const f of [...sessionParsedFiles]) {
                                unparseOneFile(f);
                            }
                            parseChoice = 'no';
                            filesToParse = [];
                        } else {
                            // Just enable the step - the parse-files row
                            // appears next so the user can pick files.
                            parseChoice = 'yes';
                        }
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'parse-files') {
                        inParseFileList = true;
                        parseFileListCursor = 0;
                        parseFileListScrollOffset = 0;
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.on('data', onParseFileListKey);
                        renderParseFileList();
                        return;
                    }

                    if (focusedRow === 'ref') {
                        refChoice = refChoice === 'yes' ? 'no' : 'yes';
                        if (refChoice === 'no') {
                            // Clear every mark this view added.
                            for (const f of [...sessionRefFiles]) {
                                referenceOnlyFiles.delete(f);
                            }
                            sessionRefFiles.clear();
                            filesToMarkRef = [];
                        }
                        renderFlowConfig();
                        return;
                    }

                    if (focusedRow === 'ref-files') {
                        inRefFileList = true;
                        refFileListSnapshot = [...selectedFiles].sort();
                        refFileListCursor = 0;
                        refFileListScrollOffset = 0;
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.on('data', onRefFileListKey);
                        renderRefFileList();
                        return;
                    }

                    if (focusedRow === 'files') {
                        inFileList = true;
                        fileListSnapshot = [...selectedFiles].sort();
                        fileListCursor = 0;
                        fileListScrollOffset = 0;
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.on('data', onFileListKey);
                        renderFileList();
                        return;
                    }

                    if (focusedRow === 'generate') {
                        await runGenerateFromFlow();
                        return;
                    }

                    return;
                }

                // ---------- E: edit the prompt directly ----------
                if (key === 'e' || key === 'E') {
                    process.stdin.removeListener('data', onFlowKey);
                    const editResult = await openTextEditor(promptText, 'USER REQUEST');
                    if (editResult.type === 'save' || typeof editResult.value === 'string') {
                        promptText = editResult.value;
                        lastPromptText = promptText;
                    }
                    process.stdin.setRawMode(true);
                    process.stdin.resume();
                    process.stdin.on('data', onFlowKey);
                    renderFlowConfig();
                    return;
                }

                // ---------- P: jump to the parse-file sub-view ----------
                if (key === 'p' || key === 'P') {
                    if (jsFiles.length === 0) {
                        process.stdin.removeListener('data', onFlowKey);
                        process.stdin.setRawMode(false);
                        console.log(`\n${YELLOW}${BOLD}⚠️  WARNING: No JavaScript/TypeScript files in the current selection.${RESET}`);
                        console.log(`${YELLOW}The CodeParser has no files to parse, so there is nothing to select.${RESET}`);
                        console.log(`${YELLOW}Select at least one .js/.jsx/.ts/.tsx/.mjs/.cjs file and try again.${RESET}`);
                        await askQuestion('Press Enter to return...');
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onFlowKey);
                        renderFlowConfig();
                        return;
                    }
                    // Automatically enable parse if it isn't yet.
                    if (parseChoice !== 'yes') {
                        parseChoice = 'yes';
                    }
                    inParseFileList = true;
                    parseFileListCursor = 0;
                    parseFileListScrollOffset = 0;
                    process.stdin.removeListener('data', onFlowKey);
                    process.stdin.on('data', onParseFileListKey);
                    renderParseFileList();
                    return;
                }

                // ---------- R: jump to the reference-file sub-view ----------
                if (key === 'r' || key === 'R') {
                    if (selectedFiles.size === 0) {
                        renderFlowConfig();
                        return;
                    }
                    inRefFileList = true;
                    refFileListSnapshot = [...selectedFiles].sort();
                    refFileListCursor = 0;
                    refFileListScrollOffset = 0;
                    process.stdin.removeListener('data', onFlowKey);
                    process.stdin.on('data', onRefFileListKey);
                    renderRefFileList();
                    return;
                }

                // ---------- H: load a recent generation ----------
                if (key === 'h' || key === 'H') {
                    process.stdin.removeListener('data', onFlowKey);
                    process.stdin.setRawMode(false);
                    const records = await loadRecentGenerations();
                    flowRecentGenerations = records;
                    if (records.length === 0) {
                        await askQuestion('No recent generations found. Press Enter to continue...');
                        process.stdin.setRawMode(true);
                        process.stdin.resume();
                        process.stdin.on('data', onFlowKey);
                        renderFlowConfig();
                        return;
                    }
                    const picked = await showRecentGenerationsPicker(records);
                    if (picked) {
                        const result = await applyRecentGeneration(picked);

                        // Update the flow-view local state from the record.
                        promptText = picked.userDemand || '';
                        lastPromptText = promptText;
                        includeInstructions = typeof picked.includeInstructions === 'boolean' ? picked.includeInstructions : true;
                        outputFormat = picked.outputFormat || 'tagged';
                        deepthinkInstruction = !!picked.deepthinkInstruction;
                        deepthinkBudget = Number.isFinite(picked.deepthinkBudget) ? picked.deepthinkBudget : 4000;
                        deepthinkStrategy = picked.deepthinkStrategy || 'auto';
                        deepthinkCustomStrategy = picked.deepthinkCustomStrategy || '';
                        splitEnabled = !!picked.splitEnabled;
                        splitMode = picked.splitMode || 'tokens';
                        splitTokensPerPart = Number.isFinite(picked.splitTokensPerPart) ? picked.splitTokensPerPart : 27000;
                        splitPartsCount = Number.isFinite(picked.splitPartsCount) ? picked.splitPartsCount : 5;

                        // Refresh the parse / reference selection from the
                        // re-parsed session state.
                        jsFiles = [...selectedFiles].filter(isJavaScriptFile);
                        sessionParsedFiles.clear();
                        if (parsedFiles.size > 0) {
                            parseChoice = 'yes';
                            filesToParse = [...parsedFiles.keys()];
                            for (const f of filesToParse) sessionParsedFiles.add(f);
                        } else {
                            parseChoice = 'no';
                            filesToParse = [];
                        }
                        sessionRefFiles.clear();
                        if (referenceOnlyFiles.size > 0) {
                            refChoice = 'yes';
                            filesToMarkRef = [...referenceOnlyFiles];
                            for (const f of filesToMarkRef) sessionRefFiles.add(f);
                        } else {
                            refChoice = 'no';
                            filesToMarkRef = [];
                        }

                        focusedRow = 'prompt';

                        clearScreen();
                        console.log(`${GREEN}${BOLD}Loaded recent generation from ${formatRelativeTime(picked.savedAt)}${RESET}`);
                        console.log(`Files selected: ${selectedFiles.size} | Tokens: ${formatNumber(totalTokens)}`);
                        if (result.missing.length > 0) {
                            console.log(`\n${YELLOW}⚠️  ${result.missing.length} saved file(s) no longer exist and were skipped:${RESET}`);
                            result.missing.forEach(f => console.log(`  • ${f}`));
                        }
                        if (result.conflicts.length > 0) {
                            console.log(`\n${RED}${BOLD}⚠️  PARSER CONFLICTS detected - the code parser configuration changed:${RESET}`);
                            for (const c of result.conflicts) {
                                console.log(`  ${RED}• ${path.basename(c.file)}${RESET}`);
                                c.issues.forEach(issue => console.log(`      - ${issue}`));
                            }
                        } else {
                            console.log(`\n${GREEN}No parser conflicts detected.${RESET}`);
                        }
                        await askQuestion('Press Enter to continue...');
                    }
                    process.stdin.setRawMode(true);
                    process.stdin.resume();
                    process.stdin.on('data', onFlowKey);
                    renderFlowConfig();
                    return;
                }

                // ---------- F: jump to the file list ----------
                if (key === 'f' || key === 'F') {
                    inFileList = true;
                    fileListSnapshot = [...selectedFiles].sort();
                    fileListCursor = 0;
                    fileListScrollOffset = 0;
                    process.stdin.removeListener('data', onFlowKey);
                    process.stdin.on('data', onFileListKey);
                    renderFileList();
                    return;
                }

                // ---------- G: generate right now ----------
                if (key === 'g' || key === 'G') {
                    await runGenerateFromFlow();
                    return;
                }

                // ---------- B / Esc: back to the browser ----------
                if (key === 'b' || key === 'B' || key === '\u001b') {
                    process.stdin.removeListener('data', onFlowKey);
                    resolve();
                    return;
                }

                // ---------- Ctrl+C: quit ----------
                if (key === '\u0003') {
                    cleanupAndExit(0);
                }
            };

            process.stdin.on('data', onFlowKey);
            renderFlowConfig();
        }).then(() => {
            // Restore the browser key handler and redraw - exactly
            // like the existing find/imports handlers do on return.
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
        });
    }

    async function showCommitSelectionFlow() {
        clearScreen();
        console.log(`${BOLD}${GREEN}=== SELECT COMMITS FROM GIT ===${RESET}\n`);

        const repos = await findGitRepos(process.cwd());
        if (repos.length === 0) {
            console.log(`${YELLOW}No .git repositories found near ${process.cwd()}${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        console.log(`Found ${repos.length} git repository(ies):\n`);
        repos.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));
        const repoChoice = await askQuestion(`\nSelect repo (1-${repos.length}, empty to cancel):`);
        if (!repoChoice || repoChoice.trim() === '') return;
        const repoIdx = parseInt(repoChoice, 10);
        if (isNaN(repoIdx) || repoIdx < 1 || repoIdx > repos.length) {
            console.log(`${RED}Invalid choice.${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }
        const repoPath = repos[repoIdx - 1];

        let branches;
        try {
            branches = await getGitBranches(repoPath);
        } catch (err) {
            console.log(`${RED}Failed to list branches: ${err.message}${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }
        if (branches.length === 0) {
            console.log(`${YELLOW}No branches found.${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        console.log(`\nBranches in ${repoPath}:\n`);
        branches.forEach((b, i) => {
            const marker = b.isCurrent ? ` ${GREEN}(current)${RESET}` : '';
            console.log(`  ${i + 1}. ${b.name}${marker}`);
        });

        const branchChoice = await askQuestion(`\nSelect branch (1-${branches.length}, empty to cancel):`);
        if (!branchChoice || branchChoice.trim() === '') return;
        const branchIdx = parseInt(branchChoice, 10);
        if (isNaN(branchIdx) || branchIdx < 1 || branchIdx > branches.length) {
            console.log(`${RED}Invalid choice.${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }
        const branchName = branches[branchIdx - 1].name;

        let commits;
        try {
            commits = await getGitCommits(repoPath, branchName, 1000);
        } catch (err) {
            console.log(`${RED}Failed to list commits: ${err.message}${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }
        if (commits.length === 0) {
            console.log(`${YELLOW}No commits found.${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        const PAGE_SIZE = 20;
        let pageIndex = 0;
        let totalPages = Math.ceil(commits.length / PAGE_SIZE);
        const selectedHashes = new Set();

        const baseCommits = commits;

        let activeRange = null;
        let activeFile = null;

        const describeFileFilter = () => {
            if (!activeFile) return '(none)';
            const order = activeFile.mode === 'oldest' ? 'oldest' : 'recent';
            const scope = activeFile.useAll ? 'ALL' : String(activeFile.customLimit);
            return `${order} ${scope}`;
        };

        const refreshFilteredList = async (selectAll) => {
            const filtered = (activeRange || activeFile)
                ? await fetchFilteredCommits(repoPath, branchName, activeRange, activeFile)
                : null;
            commits = filtered === null ? baseCommits : filtered;
            pageIndex = 0;
            totalPages = Math.max(1, Math.ceil(commits.length / PAGE_SIZE));
            if (selectAll) {
                selectedHashes.clear();
                for (const c of commits) selectedHashes.add(c.hash);
            }
        };

        while (true) {
            clearScreen();
            console.log(`${BOLD}${GREEN}=== SELECT COMMITS ===${RESET}`);
            console.log(`${BOLD}Repo:${RESET} ${YELLOW}${repoPath}${RESET}  ${BOLD}Branch:${RESET} ${YELLOW}${branchName}${RESET}`);
            console.log(`${BOLD}Page ${pageIndex + 1}/${totalPages} | Selected: ${selectedHashes.size} commit(s) | Total: ${commits.length}${RESET}`);
            if (activeRange || activeFile) {
                const filterParts = [];
                if (activeRange) filterParts.push(`range ${activeRange.startTag}..${activeRange.endTag}`);
                if (activeFile) filterParts.push(`file "${activeFile.path}" (${describeFileFilter()})`);
                console.log(`${MAGENTA}Active filters: ${filterParts.join(' + ')}${RESET}`);
                if (activeFile) {
                    const scopeLabel = activeFile.useAll ? 'ALL' : String(activeFile.customLimit);
                    const otherScope = activeFile.useAll ? String(activeFile.customLimit) : 'ALL';
                    console.log(`${MAGENTA}  o = invert order (recent<->oldest)   t = toggle ${scopeLabel}<->${otherScope}${RESET}`);
                }
            }
            console.log('-'.repeat(60));

            const pageStart = pageIndex * PAGE_SIZE;
            const pageCommits = commits.slice(pageStart, pageStart + PAGE_SIZE);
            pageCommits.forEach((c, i) => {
                const actualIndex = pageStart + i;
                const mark = selectedHashes.has(c.hash) ? `${GREEN}(*)${RESET}` : '( )';
                const shortHash = c.hash.substring(0, 8);
                const date = new Date(c.timestamp * 1000).toISOString().substring(0, 16).replace('T', ' ');
                console.log(`  ${mark} ${actualIndex + 1}. ${YELLOW}${shortHash}${RESET} ${date} ${c.subject}`);
            });
            console.log('-'.repeat(60));

            const prompt = 'Enter: nums(1,3 | 2-4) | all | none | next | prev | file | range | more | o(order) | t(toggle-all) | reset | done | cancel';
            const input = await askQuestion(`\n${prompt}:`);
            if (!input || input.trim() === '') continue;
            const cmd = input.trim().toLowerCase();

            if (cmd === 'cancel' || cmd === 'q') return;
            if (cmd === 'done' || cmd === 'd') {
                if (selectedHashes.size === 0) {
                    console.log(`${YELLOW}No commits selected - nothing to do.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }
                break;
            }
            if (cmd === 'next' || cmd === 'n') {
                if (pageIndex < totalPages - 1) pageIndex++;
                continue;
            }
            if (cmd === 'prev' || cmd === 'p') {
                if (pageIndex > 0) pageIndex--;
                continue;
            }
            if (cmd === 'file' || cmd === 'f') {
                const fileInput = await askQuestion('File path (relative to repo root, optional count after space, empty to cancel):');
                if (!fileInput || fileInput.trim() === '') continue;

                let filePath = fileInput.trim();
                let customLimit = 10;
                const fileParts = fileInput.trim().split(/\s+/);
                if (fileParts.length >= 2) {
                    const maybeLimit = parseInt(fileParts[fileParts.length - 1], 10);
                    if (Number.isFinite(maybeLimit) && maybeLimit > 0) {
                        customLimit = maybeLimit;
                        filePath = fileParts.slice(0, -1).join(' ');
                    }
                }

                const prevMode = activeFile ? activeFile.mode : 'recent';
                const prevUseAll = activeFile ? activeFile.useAll : false;

                activeFile = {
                    path: filePath,
                    customLimit,
                    mode: prevMode,
                    useAll: prevUseAll,
                };
                try {
                    await refreshFilteredList(true);
                    if (commits.length === 0) {
                        console.log(`${YELLOW}No commits match the current filters.${RESET}`);
                    } else {
                        console.log(`${GREEN}✓ ${commits.length} commit(s) matching file "${filePath}"${activeRange ? ` in range ${activeRange.startTag}..${activeRange.endTag}` : ''} (${describeFileFilter()}, all selected).${RESET}`);
                    }
                    await askQuestion('Press Enter to continue...');
                } catch (err) {
                    activeFile = null;
                    console.log(`${RED}Failed to filter by file: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                }
                continue;
            }
            if (cmd === 'range' || cmd === 'r') {
                let tags;
                try {
                    tags = await getGitTags(repoPath);
                } catch (err) {
                    console.log(`${RED}Failed to list tags: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }
                if (tags.length === 0) {
                    console.log(`${YELLOW}No tags found in repository.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }

                console.log(`\n${BOLD}Available tags (newest first):${RESET}`);
                tags.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));

                const startInput = await askQuestion('\nStart version (tag name or number, empty to cancel):');
                if (!startInput || startInput.trim() === '') continue;

                let startTag = startInput.trim();
                if (!tags.includes(startTag) && /^\d+$/.test(startTag)) {
                    const startNum = parseInt(startTag, 10);
                    if (Number.isFinite(startNum) && startNum >= 1 && startNum <= tags.length) {
                        startTag = tags[startNum - 1];
                    }
                }

                const endInput = await askQuestion('End version (tag name or number, empty to cancel):');
                if (!endInput || endInput.trim() === '') continue;

                let endTag = endInput.trim();
                if (!tags.includes(endTag) && /^\d+$/.test(endTag)) {
                    const endNum = parseInt(endInput, 10);
                    if (Number.isFinite(endNum) && endNum >= 1 && endNum <= tags.length) {
                        endTag = tags[endNum - 1];
                    }
                }

                activeRange = { startTag, endTag };
                try {
                    await refreshFilteredList(true);
                    if (commits.length === 0) {
                        console.log(`${YELLOW}No commits between ${startTag} and ${endTag}${activeFile ? ` touching "${activeFile.path}"` : ''}.${RESET}`);
                    } else {
                        console.log(`${GREEN}✓ ${commits.length} commit(s) between ${startTag} and ${endTag}${activeFile ? ` touching "${activeFile.path}" (${describeFileFilter()})` : ''} (all selected).${RESET}`);
                    }
                    await askQuestion('Press Enter to continue...');
                } catch (err) {
                    activeRange = null;
                    console.log(`${RED}Failed to filter by range: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                }
                continue;
            }
            if (cmd === 'more' || cmd === 'less') {
                if (!activeFile) {
                    console.log(`${YELLOW}No file filter active. Use "file" first, then "more" to change its count.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }

                const moreInput = await askQuestion(`Current custom limit: ${activeFile.customLimit}. New count (empty to cancel):`);
                if (!moreInput || moreInput.trim() === '') continue;

                const parsedLimit = parseInt(moreInput, 10);
                if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
                    console.log(`${RED}Invalid count. Use "t" to toggle ALL instead.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }

                activeFile = {
                    path: activeFile.path,
                    customLimit: parsedLimit,
                    mode: activeFile.mode,
                    useAll: activeFile.useAll,
                };
                try {
                    await refreshFilteredList(true);
                    if (commits.length === 0) {
                        console.log(`${YELLOW}No commits match the current filters.${RESET}`);
                    } else {
                        console.log(`${GREEN}✓ ${commits.length} commit(s) matching file "${activeFile.path}"${activeRange ? ` in range ${activeRange.startTag}..${activeRange.endTag}` : ''} (${describeFileFilter()}, all selected).${RESET}`);
                    }
                    await askQuestion('Press Enter to continue...');
                } catch (err) {
                    console.log(`${RED}Failed to update file limit: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                }
                continue;
            }
            if (cmd === 'o' || cmd === 'order') {
                if (!activeFile) {
                    console.log(`${YELLOW}No file filter active. Use "file" first.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }
                activeFile = {
                    path: activeFile.path,
                    customLimit: activeFile.customLimit,
                    mode: activeFile.mode === 'oldest' ? 'recent' : 'oldest',
                    useAll: activeFile.useAll,
                };
                try {
                    await refreshFilteredList(true);
                    const label = activeFile.mode === 'oldest' ? 'oldest' : 'recent';
                    const scope = activeFile.useAll ? 'ALL commits' : `${activeFile.customLimit} max`;
                    console.log(`${GREEN}✓ Order: ${label} first (${scope}) — ${commits.length} commit(s), all selected.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                } catch (err) {
                    console.log(`${RED}Failed to change order: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                }
                continue;
            }
            if (cmd === 't' || cmd === 'toggle') {
                if (!activeFile) {
                    console.log(`${YELLOW}No file filter active. Use "file" first.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                    continue;
                }
                activeFile = {
                    path: activeFile.path,
                    customLimit: activeFile.customLimit,
                    mode: activeFile.mode,
                    useAll: !activeFile.useAll,
                };
                try {
                    await refreshFilteredList(true);
                    const scope = activeFile.useAll ? 'ALL commits (no limit)' : `${activeFile.customLimit} max`;
                    console.log(`${GREEN}✓ Scope: ${scope} — ${commits.length} commit(s), all selected.${RESET}`);
                    await askQuestion('Press Enter to continue...');
                } catch (err) {
                    console.log(`${RED}Failed to toggle scope: ${err.message}${RESET}`);
                    await askQuestion('Press Enter to continue...');
                }
                continue;
            }
            if (cmd === 'reset') {
                activeRange = null;
                activeFile = null;
                commits = baseCommits;
                pageIndex = 0;
                totalPages = Math.max(1, Math.ceil(commits.length / PAGE_SIZE));
                selectedHashes.clear();
                console.log(`${GREEN}✓ Reset to full commit list (${commits.length} commit(s)).${RESET}`);
                await askQuestion('Press Enter to continue...');
                continue;
            }
            if (cmd === 'all' || cmd === 'a') {
                for (const c of pageCommits) selectedHashes.add(c.hash);
                continue;
            }
            if (cmd === 'none') {
                for (const c of pageCommits) selectedHashes.delete(c.hash);
                continue;
            }

            const idxs = parseIndexes(input, pageCommits.length);
            if (idxs.length === 0) {
                console.log(`${RED}Invalid input.${RESET}`);
                await askQuestion('Press Enter to continue...');
                continue;
            }
            for (const i of idxs) {
                const commit = pageCommits[i];
                if (selectedHashes.has(commit.hash)) selectedHashes.delete(commit.hash);
                else selectedHashes.add(commit.hash);
            }
        }

        const selectedArray = commits.filter(c => selectedHashes.has(c.hash)).map(c => c.hash);

        console.log(`\nGenerating diff for ${selectedArray.length} commit(s)...`);
        let diffText;
        try {
            diffText = await generateMinimalCommitDiff(repoPath, selectedArray);
        } catch (err) {
            console.log(`${RED}Failed: ${err.message}${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        if (!diffText || !diffText.trim()) {
            console.log(`${YELLOW}Empty diff.${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        const diffPath = path.join(os.tmpdir(), `struct_commits_${Date.now()}.diff`);
        await fs.writeFile(diffPath, diffText, 'utf8');
        await selectFile(diffPath);

        // Auto-mark the commit diff as REFERENCE-ONLY so the user can
        // generate directly with P or G without going through the C
        // (customize) flow just to mark it. A diff is context for the
        // AI - it must never be edited or modified by the AI.
        referenceOnlyFiles.add(diffPath);

        console.log(`\n${GREEN}(*) Diff written: ${diffPath}${RESET}`);
        console.log(`${GREEN}(*) Size: ${formatNumber(diffText.length)} characters${RESET}`);
        console.log(`${GREEN}(*) Added to selection and marked REFERENCE-ONLY (${selectedFiles.size} file(s) total).${RESET}`);
        await askQuestion('Press Enter to return...');
    }

    async function showStructGeneratedFiles() {
        clearScreen();
        console.log(`${BOLD}${GREEN}=== STRUCT-GENERATED FILES IN /tmp ===${RESET}\n`);

        const files = await listStructGeneratedTmpFiles();
        if (files.length === 0) {
            console.log(`${YELLOW}No struct-generated files found in ${os.tmpdir()}${RESET}`);
            await askQuestion('Press Enter to return...');
            return;
        }

        const toggleState = new Set();
        for (const f of files) {
            if (selectedFiles.has(f.path)) toggleState.add(f.path);
        }

        console.log(`Found ${files.length} file(s) in ${os.tmpdir()}:\n`);
        files.forEach((f, i) => {
            const mark = toggleState.has(f.path) ? `${GREEN}(*)${RESET}` : '( )';
            const sizeStr = f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`;
            const time = new Date(f.mtime).toISOString().substring(0, 16).replace('T', ' ');
            console.log(`  ${mark} ${i + 1}. ${f.name}  (${sizeStr}, ${time})`);
        });

        const input = await askQuestion('\nNumbers to toggle (1,3,5 or 2-4 | all | none | empty=cancel):');
        if (!input || input.trim() === '') return;
        const cmd = input.trim().toLowerCase();

        if (cmd === 'all' || cmd === 'a') {
            for (const f of files) toggleState.add(f.path);
        } else if (cmd === 'none' || cmd === 'n') {
            toggleState.clear();
        } else {
            const idxs = parseIndexes(input, files.length);
            if (idxs.length === 0) {
                console.log(`${RED}Invalid input.${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }
            for (const i of idxs) {
                const f = files[i];
                if (toggleState.has(f.path)) toggleState.delete(f.path);
                else toggleState.add(f.path);
            }
        }

        let added = 0;
        let removed = 0;
        for (const f of files) {
            const shouldBe = toggleState.has(f.path);
            const isSel = selectedFiles.has(f.path);
            if (shouldBe && !isSel) {
                await selectFile(f.path);
                added++;
            } else if (!shouldBe && isSel) {
                deselectFile(f.path);
                removed++;
            }
        }

        console.log(`\n${GREEN}Applied: ${added} added, ${removed} removed.${RESET}`);
        console.log(`${BOLD}Selection now: ${selectedFiles.size} file(s).${RESET}`);
        await askQuestion('Press Enter to return...');
    }

    // ========================================================
    //  REBASE ROOT of ALL selected files.
    //
    //  Detects the common root directory of the selected files,
    //  asks for ONE new root path and swaps only that leading
    //  part, keeping each file's sub-path (e.g. /a/proj/src/x.js
    //  with root /a/proj -> new root /b/proj2 = /b/proj2/src/x.js).
    //  Files that do not exist under the new root are kept where
    //  they are. Uses the SAME selectFile/deselectFile helpers as
    //  the rest of the browser, so totals stay consistent.
    // ========================================================
    async function rebaseSelectedFilesRoot() {
        if (selectedFiles.size === 0) {
            return;
        }

        process.stdin.removeListener('data', onKeypress);
        process.stdin.setRawMode(false);

        try {
            const files = [...selectedFiles].sort();

            // Common root = longest shared directory (segment-wise).
            let rootSegments = null;
            for (const f of files) {
                const segs = path.dirname(f).split(path.sep);
                if (rootSegments === null) {
                    rootSegments = segs;
                } else {
                    let i = 0;
                    while (i < rootSegments.length && i < segs.length && rootSegments[i] === segs[i]) i++;
                    rootSegments = rootSegments.slice(0, i);
                }
            }
            let oldRoot = rootSegments.join(path.sep);
            if (oldRoot === '') oldRoot = path.sep;

            console.log(`\n${YELLOW}${BOLD}=== REBASE ROOT OF SELECTED FILES ===${RESET}`);
            console.log(`Files selected: ${selectedFiles.size}`);
            console.log(`Current root (common path): ${BOLD}${oldRoot}${RESET}`);
            console.log(`Only this leading part is replaced; sub-paths are kept.`);
            console.log(`Empty answer = cancel. Relative paths and ~ are accepted.\n`);

            // Interactive prefix picker: mark with the arrow keys how
            // many leading path segments are the "old root" to replace.
            // Resolves to the chosen prefix string, false (= user wants
            // to type the path) or null (= cancelled).
            const pickOldRootSegments = (currentRoot) => new Promise(resolve => {
                const lead = currentRoot.startsWith(path.sep) ? path.sep : '';
                const segs = currentRoot.split(path.sep).filter(s => s !== '');
                let count = segs.length;
                let drawn = 0;

                const buildPrefix = (n) => {
                    const p = lead + segs.slice(0, n).join(path.sep);
                    return p === '' ? path.sep : p;
                };

                const draw = () => {
                    if (drawn > 0) process.stdout.write('\x1b[' + drawn + 'A\x1b[J');
                    const shown = segs
                        .map((s, i) => (i < count ? `${REVERSE}${GREEN}${s}${RESET}` : s))
                        .join(path.sep);
                    const rest = segs.slice(count).join(path.sep);
                    const lines = [
                        `${BOLD}Mark the part to REPLACE${RESET} (beginning of the path):`,
                        `  ${lead}${shown}`,
                        `  Will replace: ${GREEN}${BOLD}${buildPrefix(count)}${RESET}`,
                        `  Will keep:    ${rest === '' ? '(nothing - files sit directly in the root)' : path.sep + rest + path.sep + '...'}`,
                        `${YELLOW}Left/Right = mark less/more | Home/End = none/all | Enter = confirm | T = type path | Esc = cancel${RESET}`
                    ];
                    process.stdout.write(lines.join(LF) + LF);
                    drawn = lines.length;
                };

                const finish = (value) => {
                    process.stdin.removeListener('data', onKey);
                    process.stdin.setRawMode(false);
                    resolve(value);
                };

                const onKey = (k) => {
                    if (k === '\u0003' || k === '\u001b' || k === 'q' || k === 'Q') { finish(null); return; }
                    if (k === '\r' || k === '\n') { finish(buildPrefix(count)); return; }
                    if (k === 't' || k === 'T') { finish(false); return; }
                    if (k === '\u001b[D' || k === 'h') {
                        if (count > 0) count--;
                    } else if (k === '\u001b[C' || k === 'l') {
                        if (count < segs.length) count++;
                    } else if (k === '\u001b[H' || k === '\u001b[1~' || k === '0') {
                        count = 0;
                    } else if (k === '\u001b[F' || k === '\u001b[4~' || k === '$') {
                        count = segs.length;
                    } else {
                        return;
                    }
                    draw();
                };

                process.stdin.setEncoding('utf8');
                process.stdin.setRawMode(true);
                process.stdin.resume();
                process.stdin.on('data', onKey);
                draw();
            });

            const pickedRoot = await pickOldRootSegments(oldRoot);
            if (pickedRoot === null) {
                console.log(`${YELLOW}Cancelled.${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }

            let rootAnswer = '';
            if (pickedRoot === false) {
                rootAnswer = await askQuestion('Old root (type the path to replace, Enter = keep detected):');
            } else {
                oldRoot = pickedRoot;
                console.log(`\nReplacing: ${GREEN}${BOLD}${oldRoot}${RESET}  ->  (type the new root below)`);
            }
            if (rootAnswer !== '') {
                let customOld = rootAnswer;
                if (customOld === '~' || customOld.startsWith('~/')) {
                    customOld = path.join(os.homedir(), customOld.slice(1));
                }
                oldRoot = path.resolve(customOld);
            }

            const newAnswer = await askQuestion('New root path (shown in the struct only; "-" = remove mask; empty = cancel):');
            if (newAnswer === '-') {
                let cleared = 0;
                for (const f of files) {
                    if (structPathMask.delete(f)) cleared++;
                }
                console.log(`${GREEN}Path mask removed from ${cleared} file(s).${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }
            if (newAnswer === '') {
                console.log(`${YELLOW}Cancelled.${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }

            let newRootInput = newAnswer;
            if (newRootInput === '~' || newRootInput.startsWith('~/')) {
                newRootInput = path.join(os.homedir(), newRootInput.slice(1));
            }
            const newRoot = path.resolve(newRootInput);

            const mappings = [];
            let outside = 0;
            let missing = 0;

            for (const f of files) {
                const rel = path.relative(oldRoot, f);
                if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
                    outside++;
                    continue;
                }
                const target = path.join(newRoot, rel);
                // MASK only: the target file/folder does NOT need to exist.
                const exists = true;
                mappings.push({ from: f, to: target, exists });
            }

            const movable = mappings.filter(m => m.from !== m.to);

            console.log(`\n${BOLD}Preview:${RESET}`);
            mappings.slice(0, 8).forEach(m => {
                const mark = m.exists ? `${GREEN}✓${RESET}` : `${RED}✗ missing${RESET}`;
                console.log(`  ${m.from}\n    -> ${m.to} ${mark}`);
            });
            if (mappings.length > 8) {
                console.log(`  ... and ${mappings.length - 8} more`);
            }
            console.log(
                `\n${GREEN}${movable.length} file(s) will show the new path in the struct (content still read from the original files)${RESET}` +
                (missing > 0 ? ` | ${RED}${missing} not found under the new root (kept as is)${RESET}` : '') +
                (outside > 0 ? ` | ${YELLOW}${outside} outside the old root (kept as is)${RESET}` : '')
            );

            if (movable.length === 0) {
                console.log(`${YELLOW}Nothing to change.${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }

            const confirm = await askQuestion('Apply? (Y/n):');
            if (confirm.toLowerCase() === 'n') {
                console.log(`${YELLOW}Cancelled.${RESET}`);
                await askQuestion('Press Enter to return...');
                return;
            }

            // MASK: the selection keeps the REAL paths (content, parsed
            // filters and reference-only flags stay intact). Only the
            // path written in the generated struct is replaced.
            for (const m of movable) {
                structPathMask.set(m.from, m.to);
            }

            console.log(`\n${GREEN}Applied: ${movable.length} file(s) now show the new root in the generated struct.${RESET}`);
            console.log(`${BOLD}Selection unchanged: ${selectedFiles.size} file(s) (content comes from the original paths).${RESET}`);
            await askQuestion('Press Enter to return...');
        } finally {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
        }
    }

    // Present the recent-generations picker, apply the chosen record
    // to the session and print a missing/conflict summary. Returns the
    // apply result ({ missing, conflicts }) or null when cancelled.
    async function pickAndApplyRecentGeneration() {
        process.stdin.setRawMode(false);
        const records = await loadRecentGenerations();
        recentGenerationsCache = records;
        if (records.length === 0) {
            await askQuestion('No recent generations found. Press Enter to continue...');
            return null;
        }
        const picked = await showRecentGenerationsPicker(records);
        if (!picked) return null;

        const result = await applyRecentGeneration(picked);

        clearScreen();
        console.log(`${GREEN}${BOLD}Loaded recent generation from ${formatRelativeTime(picked.savedAt)}${RESET}`);
        console.log(`Files selected: ${selectedFiles.size} | Tokens: ${formatNumber(totalTokens)}`);
        if (result.missing.length > 0) {
            console.log(`\n${YELLOW}⚠️  ${result.missing.length} saved file(s) no longer exist and were skipped:${RESET}`);
            result.missing.forEach(f => console.log(`  • ${f}`));
        }
        if (result.conflicts.length > 0) {
            console.log(`\n${RED}${BOLD}⚠️  PARSER CONFLICTS detected - the code parser configuration changed:${RESET}`);
            for (const c of result.conflicts) {
                console.log(`  ${RED}• ${path.basename(c.file)}${RESET}`);
                c.issues.forEach(issue => console.log(`      - ${issue}`));
            }
        } else {
            console.log(`\n${GREEN}No parser conflicts detected.${RESET}`);
        }
        await askQuestion('Press Enter to continue...');
        return result;
    }

    const onKeypress = async (key) => {
        const maxEntries = getMaxEntries();

        if (key === '\u001b[A') {
            if (cursorIndex > 0) cursorIndex--;
            render();
            return;
        }

        if (key === '\u001b[B') {
            if (cursorIndex < entries.length - 1) cursorIndex++;
            render();
            return;
        }

        if (key === '\u001b[5~') {
            cursorIndex = Math.max(0, cursorIndex - maxEntries);
            render();
            return;
        }

        if (key === '\u001b[6~') {
            cursorIndex = Math.min(entries.length - 1, cursorIndex + maxEntries);
            render();
            return;
        }

        if (key === ' ') {
            if (entries.length > 0 && cursorIndex >= 0 && cursorIndex < entries.length) {
                const entry = entries[cursorIndex];

                if (!entry.isDirectory()) {
                    const fullPath = path.join(currentDirectory, entry.name);
                    await toggleFile(fullPath);
                }
            }

            render();
            return;
        }

        if (key === '\r' || key === '\n') {
            if (entries.length > 0 && cursorIndex >= 0 && cursorIndex < entries.length) {
                const entry = entries[cursorIndex];

                if (entry.isDirectory()) {
                    currentDirectory = path.join(currentDirectory, entry.name);
                    entries = await readDirectory(currentDirectory);
                    cursorIndex = 0;
                    scrollOffset = 0;
                } else {
                    const fullPath = path.join(currentDirectory, entry.name);
                    await toggleFile(fullPath);
                }
            }

            render();
            return;
        }

        if (key === 'a') {
            await toggleAllInCurrentDirectory();
            render();
            return;
        }

        if (key === 'A') {
            await toggleAllRecursivelyFromCurrentDirectory();
            render();
            return;
        }

        if (key === 'l' || key === 'L') {
            // FLOW CONFIGURATION view - the prompt is the main focus
            // and every flow option (including parse & reference-only
            // selection) is editable below it.
            await showSelectedFilesList();
            return;
        }

        if (key === 'h' || key === 'H') {
            // RECENT GENERATIONS: pick a previous generation, load the
            // SAME files and re-parse the UPDATED files (with parser
            // conflict warnings).
            process.stdin.removeListener('data', onKeypress);
            await pickAndApplyRecentGeneration();
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 'I') {
            // Select a JS/TS file AND every file it imports (recursively).
            // Prompts for depth; Enter = 1 layer (default), "all" = full graph.
            // Reuses the exact same raw-mode toggling pattern as the
            // existing `f` (find) handler, and calls the SAME selectFile()
            // helper used everywhere else - no other logic is touched.
            if (entries.length === 0 || cursorIndex < 0 || cursorIndex >= entries.length) {
                render();
                return;
            }

            const entry = entries[cursorIndex];

            if (entry.isDirectory()) {
                render();
                return;
            }

            const fullPath = path.join(currentDirectory, entry.name);

            if (!isJavaScriptFile(fullPath)) {
                // Non-JS file: nothing to expand, just select it normally.
                if (!selectedFiles.has(fullPath)) {
                    await selectFile(fullPath);
                }
                render();
                return;
            }

            // Temporarily leave raw mode so readline can prompt cleanly.
            process.stdin.removeListener('data', onKeypress);
            process.stdin.setRawMode(false);

            console.log(`\n${YELLOW}${BOLD}=== SELECT WITH IMPORTS ===${RESET}`);
            console.log(`File: ${path.basename(fullPath)}`);
            console.log(`Selects the file and every file it imports (recursively).`);
            console.log(`Depth 1 = direct imports only. Press Enter for default (1).`);
            console.log(`Type "all" for the full import graph (unlimited depth).\n`);

            const depthAnswer = await askQuestion('Import depth (default 1, or "all"):');

            let maxDepth = 1;
            const trimmedDepth = depthAnswer.trim().toLowerCase();

            if (trimmedDepth === 'all') {
                maxDepth = Infinity;
            } else if (trimmedDepth !== '') {
                const parsed = parseInt(trimmedDepth, 10);
                if (!isNaN(parsed) && parsed >= 0) {
                    maxDepth = parsed;
                }
            }

            const depthLabel = maxDepth === Infinity ? 'all' : String(maxDepth);
            console.log(`\nCollecting imports (depth: ${depthLabel})...`);

            let importedFiles = [];

            try {
                importedFiles = await collectImportedFiles(fullPath, maxDepth);
            } catch (err) {
                console.log(`${RED}Error collecting imports: ${err.message}${RESET}`);
            }

            let newlySelected = 0;

            for (const importedFile of importedFiles) {
                if (!selectedFiles.has(importedFile)) {
                    await selectFile(importedFile);
                    newlySelected++;
                }
            }

            console.log(
                `${GREEN}✓ Found ${importedFiles.length} file(s), ` +
                `added ${newlySelected} new selection(s).${RESET}`
            );
            await askQuestion('Press Enter to return...');

            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 'f' || key === 'F') {
            // Temporarily leave raw mode so readline can prompt cleanly.
            process.stdin.removeListener('data', onKeypress);
            process.stdin.setRawMode(false);

            console.log(`\n${YELLOW}${BOLD}=== FIND FILES ===${RESET}`);
            console.log(`Recursive search under: ${currentDirectory}`);
            console.log(`${BOLD}Smart case:${RESET} lowercase = case-insensitive, any UPPERCASE = case-sensitive`);
            console.log(`${MAGENTA}(node_modules, .git and other junk dirs are skipped)${RESET}`);
            console.log(`${BOLD}Weighting:${RESET} filename matches score highest; content hits score lower.`);
            console.log(`${BOLD}Long prompts:${RESET} the query is tokenized - unique words get more weight,`);
            console.log(`common prompt words (please, help, find, the, ...) get much less.`);
            console.log(`A temperature slider in the results view lets you relax/strict the`);
            console.log(`similarity threshold in real time (like a volume knob).\n`);

            const rawTerm = await askQuestion('Enter search term (empty to cancel):');

            if (!rawTerm || rawTerm.trim() === '') {
                process.stdin.setRawMode(true);
                process.stdin.resume();
                process.stdin.on('data', onKeypress);
                render();
                return;
            }

            const term = rawTerm.trim();
            const caseSensitive = /[A-Z]/.test(term);

            console.log(`\nSearching for "${term}" (${caseSensitive ? 'case-sensitive' : 'case-insensitive'})...`);

            const startTime = Date.now();

            let allFiles = [];
            try {
                allFiles = await collectSearchableFiles(currentDirectory);
            } catch (err) {
                console.error(`${RED}Failed to walk directory: ${err.message}${RESET}`);
            }

            // Skip already-selected files - no need to re-read them.
            const filesToSearch = allFiles.filter(f => !selectedFiles.has(f));

            console.log(`Candidate files: ${formatNumber(filesToSearch.length)}`);

            let results = [];
            try {
                results = await searchFilesForTermScored(filesToSearch, term, caseSensitive, 32);
            } catch (err) {
                console.error(`${RED}Search error: ${err.message}${RESET}`);
            }

            // ============================================================
            //  ADDITIONAL LAYER (post-scoring): .gitignore filename penalty.
            //
            //  Runs AFTER all existing scoring layers, leaving them
            //  completely untouched. It ONLY lowers the score of
            //  candidates whose filename matched the search term AND
            //  whose filename matches a .gitignore pattern. Content-only
            //  matches keep their exact original score.
            //
            //  Best-effort: if .gitignore is missing/unreadable, or the
            //  layer throws for any reason, the original results are
            //  used unchanged so nothing can break the search.
            // ============================================================
            try {
                const gitignorePatterns = await loadRootGitignorePatterns(currentDirectory);
                if (gitignorePatterns.length > 0) {
                    results = applyGitignoreFilenamePenalty(results, gitignorePatterns, term);
                }
            } catch {
                // Ignore - the penalty layer must never abort a search.
            }

            const elapsed = Date.now() - startTime;

            console.log(`\n${GREEN}${BOLD}✓ Search complete${RESET}`);
            console.log(`  Elapsed:   ${elapsed} ms`);
            console.log(`  Scanned:   ${formatNumber(filesToSearch.length)} file(s)`);
            console.log(`  Matched:   ${formatNumber(results.length)} candidate(s)`);
            if (results.length > 0) {
                console.log(`  Top score: ${results[0].score}  (${path.relative(currentDirectory, results[0].path) || results[0].path})`);
            }

            if (results.length === 0) {
                await askQuestion(`\n${YELLOW}No matches found. Press Enter to return...${RESET}`);
                process.stdin.setRawMode(true);
                process.stdin.resume();
                process.stdin.on('data', onKeypress);
                render();
                return;
            }

            // Enter the dedicated FIND-RESULTS view with SCORED results.
            // The view has a temperature slider that filters candidates
            // and mirrors selection in real time.
            await showFindResultsView(results);

            // Restore the main menu after the find-results view returns (B pressed).
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 'g' || key === 'G') {
            // DEFAULT: generate the struct directly using the flow's
            // DEFAULT values - no wizard, no parsing, AI instructions ON,
            // output format = Tagged replacements. This is the old D key
            // behaviour, now on G.
            //
            // The shared REFERENCE-ONLY set is honoured here so that the
            // commit diff auto-marked by the `s` flow (and any other
            // reference-only file) is included as context without the
            // user having to go through the C (customize) flow.
            //
            // Safe with no files selected: just render and return, no
            // listener is ever detached/re-attached here, so repeated
            // presses cannot accumulate duplicate listeners.
            if (selectedFiles.size === 0) {
                render();
                return;
            }

            process.stdin.removeListener('data', onKeypress);
            process.stdin.setRawMode(false);

            console.log(`\n${GREEN}${BOLD}=== GENERATING STRUCT ===${RESET}\n`);
            console.log(`Selected files:  ${selectedFiles.size}`);
            console.log(`AI instructions: yes`);
            console.log(`Output format:   Tagged replacements`);
            console.log(`Parsing:         skipped (default)`);
            console.log(`Reference-only:  ${referenceOnlyFiles.size === 0 ? 'none (default)' : referenceOnlyFiles.size}\n`);

            await generateStruct([...selectedFiles], 'struct.txt', {
                includeInstructions: true,
                userDemand: '',
                outputFormat: 'tagged',
                parsedFiles: new Map(),
                referenceOnlyFiles,
            });

            // Update fixed "last" state (direct generation - no wizard).
            await saveLastState({
                version: 1,
                files: [...selectedFiles],
                includeInstructions: true,
                userDemand: '',
                outputFormat: 'tagged',
                parsed: {},
                referenceOnly: [...referenceOnlyFiles],
                deepthinkInstruction: false,
                deepthinkBudget: 4000,
                deepthinkStrategy: 'auto',
                deepthinkCustomStrategy: '',
                splitEnabled: false,
                splitMode: 'tokens',
                splitTokensPerPart: 27000,
                splitPartsCount: 5,
            }, totalTokens);

            cleanupAndExit(0);
            return;
        }

        if (key === 'c' || key === 'C') {
            // CUSTOMIZE: enter the full wizard (the old G behaviour).
            await handleGenerate();
            // If we reach here, the user cascaded all the way back from the
            // first wizard row (or the wizard exited early because no files
            // were selected). handleGenerate() already detached the handler
            // at its start, so reattach once and redraw.
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 'p' || key === 'P') {
            // GENERATE + USER REQUEST: skip the entire wizard, only ask
            // for the USER REQUEST text (via the robust multi-line editor),
            // then generate with default values (AI instructions ON,
            // tagged output, no parsing, no ref-only).
            //
            // This used to be the R key. Now it is the P key.
            //
            // The editor opens PRE-FILLED with `lastPromptText`, so:
            //   * pressing P, typing a prompt, then Ctrl+C (cancel)
            //     returns to the file browser with the typed text
            //     preserved in `lastPromptText`, and
            //   * pressing P again re-opens the editor with that same
            //     text pre-loaded - nothing is silently lost.
            // The editor also provides Ctrl+L (with a Y/N confirmation)
            // for the user to explicitly clear the whole buffer.
            if (selectedFiles.size === 0) {
                render();
                return;
            }

            process.stdin.removeListener('data', onKeypress);

            // Open the robust multi-line editor. It manages raw mode
            // itself and restores the previous state on exit.
            const editResult = await openTextEditor(lastPromptText, 'USER REQUEST');

            if (editResult.type === 'cancel') {
                // Persist the current editor text so a later P press
                // shows the same content again, even though the user
                // cancelled instead of saving.
                if (typeof editResult.value === 'string') {
                    lastPromptText = editResult.value;
                }
                process.stdin.on('data', onKeypress);
                render();
                return;
            }

            const userDemand = editResult.value;
            lastPromptText = userDemand;

            if (!userDemand || userDemand.trim() === '') {
                console.log(`\n${YELLOW}Empty request - cancelling.${RESET}`);
                process.stdin.on('data', onKeypress);
                render();
                return;
            }

            console.log(`\n${GREEN}${BOLD}=== GENERATE WITH USER REQUEST ===${RESET}\n`);
            console.log(`Selected files:  ${selectedFiles.size}`);
            console.log(`AI instructions: yes`);
            console.log(`Output format:   Tagged replacements`);
            console.log(`Parsing:         skipped`);
            console.log(`Reference-only:  ${referenceOnlyFiles.size === 0 ? 'none' : referenceOnlyFiles.size}
`);

            await generateStruct([...selectedFiles], 'struct.txt', {
                includeInstructions: true,
                userDemand: userDemand.trim(),
                outputFormat: 'tagged',
                parsedFiles: new Map(),
                referenceOnlyFiles,
            });

            // Update fixed "last" state (P flow - remember the prompt
            // text so `node Struct.js last` reopens the editor pre-filled).
            await saveLastState({
                version: 1,
                files: [...selectedFiles],
                includeInstructions: true,
                userDemand: userDemand.trim(),
                outputFormat: 'tagged',
                parsed: {},
                referenceOnly: [...referenceOnlyFiles],
                deepthinkInstruction: false,
                deepthinkBudget: 4000,
                deepthinkStrategy: 'auto',
                deepthinkCustomStrategy: '',
                splitEnabled: false,
                splitMode: 'tokens',
                splitTokensPerPart: 27000,
                splitPartsCount: 5,
                promptFlow: {
                    enabled: true,
                    lastPrompt: userDemand.trim(),
                },
            }, totalTokens);

            cleanupAndExit(0);
            return;
        }

        if (key === 's' || key === 'S') {
            process.stdin.removeListener('data', onKeypress);
            process.stdin.setRawMode(false);
            await showCommitSelectionFlow();
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 't' || key === 'T') {
            process.stdin.removeListener('data', onKeypress);
            process.stdin.setRawMode(false);
            await showStructGeneratedFiles();
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        if (key === 'R') {
            await rebaseSelectedFilesRoot();
            return;
        }

        if (key === 'b' || key === 'B') {
            const parent = path.dirname(currentDirectory);

            if (parent !== currentDirectory) {
                currentDirectory = parent;
                entries = await readDirectory(currentDirectory);
                cursorIndex = 0;
                scrollOffset = 0;
            }

            render();
            return;
        }

        if (key === 'q' || key === 'Q' || key === '\u0003') {
            cleanupAndExit(0);
            return;
        }
    };

    function parseIndexes(input, max) {
        const result = new Set();
        const parts = input.split(',');
        
        for (const part of parts) {
            const range = part.split('-').map(s => s.trim()).filter(Boolean);
            if (range.length === 2) {
                const start = parseInt(range[0], 10);
                const end = parseInt(range[1], 10);
                if (!isNaN(start) && !isNaN(end)) {
                    for (let i = Math.max(1, start); i <= Math.min(end, max); i++) {
                        result.add(i - 1);
                    }
                }
            } else if (range.length === 1) {
                const idx = parseInt(range[0], 10);
                if (!isNaN(idx) && idx >= 1 && idx <= max) {
                    result.add(idx - 1);
                }
            }
        }
        
        return [...result];
    }

    // ========================================================
    //  RESTORE state when called with an initialState (e.g.
    //  `node Struct.js last`). Pre-populates the selection and
    //  re-parses previously parsed files. All existing behavior
    //  is untouched when no initialState is provided.
    // ========================================================
    if (initialState) {
        // Re-opened from struct_parts/ (or a `last` saved from it): every
        // generation that does not choose its own split regenerates in
        // parts again, with the same part size as the merged parts.
        if (initialState.splitDefault === true && initialState.splitEnabled === true) {
            structDefaultSplit = {
                splitEnabled: true,
                splitMode: initialState.splitMode === 'parts' ? 'parts' : 'tokens',
                splitTokensPerPart: (Number.isFinite(initialState.splitTokensPerPart) && initialState.splitTokensPerPart > 0)
                    ? initialState.splitTokensPerPart : 20000,
                splitPartsCount: (Number.isFinite(initialState.splitPartsCount) && initialState.splitPartsCount > 0)
                    ? initialState.splitPartsCount : 5,
            };
        }
        // Persist any previously-typed prompt so pressing P right
        // after a resume (or after loading a struct file) re-opens
        // the editor pre-filled with the saved request text.
        if (typeof initialState.userDemand === 'string' && initialState.userDemand) {
            lastPromptText = initialState.userDemand;
        }

        if (Array.isArray(initialState.files)) {
            for (const filePath of initialState.files) {
                try {
                    await fs.access(filePath);
                    await selectFile(filePath);
                } catch {
                    // missing file - skip
                }
            }
        }

        if (Array.isArray(initialState.referenceOnly)) {
            for (const filePath of initialState.referenceOnly) {
                if (selectedFiles.has(filePath)) {
                    referenceOnlyFiles.add(filePath);
                }
            }
        }

        if (initialState.parsed && typeof initialState.parsed === 'object') {
            for (const [filePath, parseInfo] of Object.entries(initialState.parsed)) {
                if (!selectedFiles.has(filePath)) continue;
                if (!parseInfo || !parseInfo.selection) continue;
                try {
                    CodeParser.parse(filePath);
                    const summary = CodeParser.getSummary();
                    const filtered = CodeParser.generateFiltered(parseInfo.selection);
                    const report = CodeParser.getLastReport();
                    const originalContent = await fs.readFile(filePath, 'utf8');
                    if (filtered && filtered.trim()) {
                        parsedFiles.set(filePath, {
                            parsedContent: filtered,
                            originalSize: originalContent.length,
                            parsedSize: filtered.length,
                            stats: summary,
                            notes: report.notes || [],
                            validation: report.validation || { ok: true, issues: [] },
                            selection: parseInfo.selection,
                        });

                        // NEW: Update the selected token count so the
                        // browser header, selected-files view and the
                        // wizard previews reflect the RE-PARSED size
                        // instead of the original on-disk size.
                        const parsedTokenCount = Math.max(1, Math.round(filtered.length / 4));
                        const previousTokenCount = selectedTokenCounts.get(filePath) || 0;
                        selectedTokenCounts.set(filePath, parsedTokenCount);
                        totalTokens += (parsedTokenCount - previousTokenCount);
                    }
                } catch {
                    // ignore re-parse errors - selection may no longer fit
                }
            }
        }

        if (initialState.wizard && initialState.wizard.enabled) {
            pendingWizardResume = initialState.wizard;
        }
        if (initialState.promptFlow && initialState.promptFlow.enabled) {
            pendingPromptResume = initialState.promptFlow;
        }
    }

    process.stdin.on('data', onKeypress);
    render();

    // If the restored state came from a customize-wizard flow,
    // auto-open the wizard and jump to its last step so the user
    // can review / press Enter to regenerate. Left Arrow backs
    // out of the wizard back into the browser as usual.
    if (initialState && initialState.wizard && initialState.wizard.enabled) {
        await handleGenerate();
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onKeypress);
        render();
    }

    // If the restored state came from a P (generate with request)
    // flow, reopen the multi-line prompt editor pre-filled with the
    // last prompt text. Cancelling returns to the browser; saving
    // regenerates with the edited prompt using the same defaults.
    if (initialState && initialState.promptFlow && initialState.promptFlow.enabled) {
        pendingPromptResume = null;

        const editResult = await openTextEditor(lastPromptText, 'USER REQUEST');

        if (editResult.type === 'cancel') {
            // Persist the current editor text so a later P press shows
            // the same content again, even after a cancel.
            if (typeof editResult.value === 'string') {
                lastPromptText = editResult.value;
            }
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        const userDemand = editResult.value;
        lastPromptText = userDemand;

        if (!userDemand || userDemand.trim() === '') {
            process.stdin.setRawMode(true);
            process.stdin.resume();
            process.stdin.on('data', onKeypress);
            render();
            return;
        }

        console.log(`\n${GREEN}${BOLD}=== GENERATE WITH USER REQUEST ===${RESET}\n`);
        console.log(`Selected files:  ${selectedFiles.size}`);
        console.log(`AI instructions: yes`);
        console.log(`Output format:   Tagged replacements`);
        console.log(`Parsing:         skipped`);
        console.log(`Reference-only:  none\n`);

        await generateStruct([...selectedFiles], 'struct.txt', {
            includeInstructions: true,
            userDemand: userDemand.trim(),
            outputFormat: 'tagged',
            parsedFiles: new Map(),
            referenceOnlyFiles: new Set(),
        });

        // Keep the "last" state in sync so repeated `last` runs
        // remember the (possibly edited) prompt.
        await saveLastState({
            version: 1,
            files: [...selectedFiles],
            includeInstructions: true,
            userDemand: userDemand.trim(),
            outputFormat: 'tagged',
            parsed: {},
            referenceOnly: [],
            deepthinkInstruction: false,
            deepthinkBudget: 4000,
            deepthinkStrategy: 'auto',
            deepthinkCustomStrategy: '',
            splitEnabled: false,
            splitMode: 'tokens',
            splitTokensPerPart: 27000,
            splitPartsCount: 5,
            promptFlow: {
                enabled: true,
                lastPrompt: userDemand.trim(),
            },
        }, totalTokens);

        cleanupAndExit(0);
        return;
    }
}

// ============================================================
//  SELF-TEST RUNNER
//
//  Usage:
//      node Struct.js --test
//      node Struct.js -test
//
//  Runs ONE general end-to-end test of the struct interface,
//  using THIS file itself as the input. It exercises the core
//  pipeline the tool depends on and reports PASS/FAIL for every
//  check:
//
//    * token estimation
//    * generateStruct on the file itself (FILE: header,
//      AI INSTRUCTIONS, USER REQUEST, safety warning, real
//      source content present)
//    * splitContentIntoParts (multiple parts, lossless
//      reconstruction of the original content)
//    * extractStateFromStruct (FILE: paths + USER REQUEST
//      round-trip)
//    * extractImportSpecifiers (relative + bare specifiers)
//    * parseCustomTokenBudget (valid + invalid inputs)
//    * temperatureToThreshold (monotonic, ends at 0)
//    * scoreFileMatch (filename hit beats unrelated file)
//    * hasSpecialPathPattern (._ detection)
//
//  The test writes everything inside a dedicated temporary
//  directory that is removed at the end, so it never touches
//  the user's working tree. Exits with code 1 when any check
//  fails (so it can be chained in scripts).
// ============================================================
async function runStructTest() {
    const TEST_DIR = path.join(os.tmpdir(), `struct_test_${Date.now()}_${process.pid}`);
    const SELF_FILE = fileURLToPath(import.meta.url);

    let passed = 0;
    let failed = 0;

    const check = (name, condition, detail = '') => {
        if (condition) {
            passed++;
            console.log(`${GREEN}✓ PASS${RESET}  ${name}`);
        } else {
            failed++;
            console.log(`${RED}✗ FAIL${RESET}  ${name}${detail ? '  ' + RED + '(' + detail + ')' + RESET : ''}`);
        }
    };

    console.log(`${BOLD}${GREEN}=== STRUCT SELF-TEST ===${RESET}`);
    console.log(`Test input file: ${SELF_FILE}`);
    console.log(`Test workspace:  ${TEST_DIR}\n`);

    // ------------------------------------------------------------------
    //  Test 1: token estimation (4 chars == 1 token, project-wide ratio)
    // ------------------------------------------------------------------
    try {
        const tokens = estimateStructTokens('a'.repeat(4000));
        check('estimateStructTokens: 4000 chars -> 1000 tokens', tokens === 1000, `got ${tokens}`);
    } catch (err) {
        check('estimateStructTokens', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 2: generateStruct on THIS file (end-to-end pipeline).
    // ------------------------------------------------------------------
    let generatedPath = null;
    try {
        await fs.mkdir(TEST_DIR, { recursive: true });
        generatedPath = path.join(TEST_DIR, 'test_struct.txt');

        await generateStruct([SELF_FILE], generatedPath, {
            includeInstructions: true,
            userDemand: 'SELF TEST REQUEST',
            outputFormat: 'tagged',
        });

        const content = await fs.readFile(generatedPath, 'utf8');

        check('generateStruct: output file created and non-empty', content.length > 0);
        check('generateStruct: contains AI INSTRUCTIONS header', content.includes('AI INSTRUCTIONS'));
        check('generateStruct: contains USER REQUEST line',
            content.includes('USER REQUEST: SELF TEST REQUEST'));
        check('generateStruct: contains FILE: header for THIS file',
            content.includes(`FILE: ${SELF_FILE}`));
        check('generateStruct: contains real source content from this file',
            content.includes('async function main()'));
        check('generateStruct: contains safety warning block',
            content.includes('CRITICAL WARNING  -  THE CODE IS 100% WORKING'));
    } catch (err) {
        check('generateStruct on self', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 3: splitContentIntoParts - multiple parts + lossless join.
    // ------------------------------------------------------------------
    try {
        if (generatedPath) {
            const content = await fs.readFile(generatedPath, 'utf8');
            const smallTarget = 1000;
            const parts = splitContentIntoParts(content, smallTarget);

            check('splitContentIntoParts: produced multiple parts',
                parts.length > 1, `got ${parts.length}`);

            let reconstructed = '';
            for (const p of parts) reconstructed += p.content;

            check('splitContentIntoParts: lossless reconstruction',
                reconstructed === content,
                `orig=${content.length} recon=${reconstructed.length}`);
        } else {
            check('splitContentIntoParts', false, 'skipped - generateStruct did not produce a file');
        }
    } catch (err) {
        check('splitContentIntoParts', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 4: extractStateFromStruct - FILE: paths + USER REQUEST.
    // ------------------------------------------------------------------
    try {
        if (generatedPath) {
            const state = await extractStateFromStruct(generatedPath);

            check('extractStateFromStruct: found files',
                Array.isArray(state.files) && state.files.length > 0,
                `got ${state.files ? state.files.length : 0}`);

            check('extractStateFromStruct: includes self path',
                state.files.includes(SELF_FILE));

            check('extractStateFromStruct: extracted USER REQUEST',
                state.userDemand === 'SELF TEST REQUEST',
                `got "${state.userDemand}"`);
        } else {
            check('extractStateFromStruct', false, 'skipped - no generated struct file');
        }
    } catch (err) {
        check('extractStateFromStruct', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 5: extractImportSpecifiers - relative + bare specifiers.
    // ------------------------------------------------------------------
    try {
        const source = [
            "import { a } from './local.js';",
            "import b from 'somepackage';",
            "const c = require('./other');",
            "const d = require('anotherpkg');",
        ].join('\n');
        const specs = extractImportSpecifiers(source);

        check('extractImportSpecifiers: relative import found',
            specs.includes('./local.js'));
        check('extractImportSpecifiers: bare package found',
            specs.includes('somepackage'));
        check('extractImportSpecifiers: require() relative found',
            specs.includes('./other'));
        check('extractImportSpecifiers: require() bare found',
            specs.includes('anotherpkg'));
    } catch (err) {
        check('extractImportSpecifiers', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 6: parseCustomTokenBudget - valid + invalid inputs.
    // ------------------------------------------------------------------
    try {
        check('parseCustomTokenBudget: "10000" -> 10000',
            parseCustomTokenBudget('10000') === 10000);
        check('parseCustomTokenBudget: "10.000" -> 10000',
            parseCustomTokenBudget('10.000') === 10000);
        check('parseCustomTokenBudget: "10 000" -> 10000',
            parseCustomTokenBudget('10 000') === 10000);
        check('parseCustomTokenBudget: "10,000" -> 10000',
            parseCustomTokenBudget('10,000') === 10000);
        check('parseCustomTokenBudget: "abc" -> null',
            parseCustomTokenBudget('abc') === null);
        check('parseCustomTokenBudget: "-5" -> null',
            parseCustomTokenBudget('-5') === null);
        check('parseCustomTokenBudget: "0" -> null',
            parseCustomTokenBudget('0') === null);
    } catch (err) {
        check('parseCustomTokenBudget', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 7: temperatureToThreshold - monotonic, ends at 0.
    // ------------------------------------------------------------------
    try {
        const t0 = temperatureToThreshold(0, 10);
        const t5 = temperatureToThreshold(5, 10);
        const t10 = temperatureToThreshold(10, 10);

        check('temperatureToThreshold: strictly decreasing with temperature',
            t0 > t5 && t5 > t10,
            `t0=${t0} t5=${t5} t10=${t10}`);
        check('temperatureToThreshold: maximum temperature -> 0',
            t10 === 0, `got ${t10}`);
    } catch (err) {
        check('temperatureToThreshold', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 8: scoreFileMatch - filename hit beats unrelated file.
    // ------------------------------------------------------------------
    try {
        const scoreNamed = scoreFileMatch('/some/path/myfile.js', 'myfile', 0);
        const scoreUnrelated = scoreFileMatch('/some/path/other.js', 'myfile', 0);

        check('scoreFileMatch: filename match beats unrelated file',
            scoreNamed > scoreUnrelated,
            `named=${scoreNamed} unrelated=${scoreUnrelated}`);
    } catch (err) {
        check('scoreFileMatch', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Test 9: hasSpecialPathPattern - ._ directory detection.
    // ------------------------------------------------------------------
    try {
        check('hasSpecialPathPattern: detects ._ directory',
            hasSpecialPathPattern(['/a/._/b.js']) === true);
        check('hasSpecialPathPattern: ignores normal paths',
            hasSpecialPathPattern(['/a/b/c.js']) === false);
    } catch (err) {
        check('hasSpecialPathPattern', false, err.message);
    }

    // ------------------------------------------------------------------
    //  Cleanup - remove the temporary test workspace.
    // ------------------------------------------------------------------
    try {
        await fs.rm(TEST_DIR, { recursive: true, force: true });
    } catch {
        // Best-effort cleanup - never fail the test on this.
    }

    // ------------------------------------------------------------------
    //  Summary
    // ------------------------------------------------------------------
    console.log(`\n${BOLD}${'─'.repeat(50)}${RESET}`);
    console.log(`${BOLD}Results:${RESET} ${GREEN}${passed} passed${RESET}, ${failed > 0 ? RED : ''}${failed} failed${RESET}`);
    console.log(`${BOLD}${'─'.repeat(50)}${RESET}\n`);

    if (failed > 0) {
        console.error(`${RED}${BOLD}SELF-TEST FAILED.${RESET}`);
        process.exit(1);
    }

    console.log(`${GREEN}${BOLD}SELF-TEST PASSED.${RESET}\n`);
}

// ============================================================
//  DIRECT RUNNER: extract the USER REQUEST from a struct file.
//
//  Usage:
//      node Struct.js extract <structfile>
//
//  Input:
//      Any struct file produced by `generateStruct` above
//      (the same format this project emits).
//
//  Behavior:
//      * Reads the struct file as UTF-8 text.
//      * Finds the "USER REQUEST: " marker.
//      * Extracts everything between the marker and the next
//        structural section marker (a run of 50+ identical
//        chars from - # ! * =, which is how every block below
//        the USER REQUEST is separated).
//      * Writes the extracted text to "./result" (no extension).
//
//  If no USER REQUEST is present, or the section is empty,
//  the result file is NOT created and the process exits with
//  code 1.
//
//  Purely additive: this does NOT touch the interactive flow,
//  the wizard, the generate flow, or any save/load behavior.
// ============================================================
async function extractUserRequestFromStruct(structFilePath, outputFileName = 'result') {
    let content;

    try {
        content = await fs.readFile(structFilePath, 'utf8');
    } catch (err) {
        console.error(`Error reading struct file "${structFilePath}": ${err.message}`);
        process.exit(1);
    }

    // Normalize line endings so the section markers always match
    // regardless of whether the file was written on Windows.
    content = content.replace(/\r\n/g, '\n');

    const marker = 'USER REQUEST: ';
    const markerIdx = content.indexOf(marker);

    if (markerIdx === -1) {
        console.error('No USER REQUEST found in the struct file.');
        console.error('Nothing was written to the result file.');
        process.exit(1);
    }

    // Everything after the marker is a candidate for the request
    // body. It ends at the FIRST structural marker that follows:
    // a run of 50+ identical chars from - # ! * = at the start of
    // a line. These are the delimiters used by every subsequent
    // block (deepthink, safety warning, parsed-files, reference-
    // only, output format, and the per-file headers themselves).
    const afterMarker = content.slice(markerIdx + marker.length);
    const endMatch = afterMarker.match(/\n[-#!*=]{50,}/);

    let request = endMatch
        ? afterMarker.slice(0, endMatch.index)
        : afterMarker;

    // Preserve internal blank lines exactly; only strip trailing
    // whitespace/newlines so the result ends with clean content.
    request = request.replace(/\s+$/, '');

    if (!request || request.trim() === '') {
        console.error('USER REQUEST section is empty - nothing to write.');
        process.exit(1);
    }

    await fs.writeFile(outputFileName, request + '\n', 'utf8');

    console.log(`USER REQUEST extracted to: ${path.resolve(outputFileName)}`);
    console.log(`Length: ${request.length} characters, ${request.split('\n').length} line(s)`);
}

// ============================================================
//  DIRECT RUNNER: detect a struct-generated file by CONTENT.
//
//  A file is considered a struct file if it contains at least
//  one of the structural markers that `generateStruct` always
//  emits:
//    * a 50-char "=" rule around a "FILE: <path>" header
//    * the "USER REQUEST: " label
//    * an "OUTPUT FORMAT: " label
//
//  This makes detection name-independent: struct.txt, a renamed
//  copy, or ANY file that contains struct-generated content is
//  recognized regardless of its path. Never throws - unreadable
//  or missing files simply return false.
//
//  Purely additive: read-only helper. Does NOT touch any existing
//  behavior anywhere.
// ============================================================
async function isStructGeneratedFile(filePath) {
    let content;
    try {
        content = await fs.readFile(filePath, 'utf8');
    } catch {
        return false;
    }

    // Fast reject on obviously unrelated files.
    if (
        !content.includes('USER REQUEST: ') &&
        !content.includes('OUTPUT FORMAT: ') &&
        !/^={50}\nFILE: /m.test(content)
    ) {
        return false;
    }

    return (
        /^={50}\nFILE: .+\n={50}$/m.test(content) ||
        content.includes('USER REQUEST: ') ||
        content.includes('OUTPUT FORMAT: ')
    );
}

// ============================================================
//  DIRECT RUNNER: rebuild a session state from a struct file.
//
//  Usage (from main):
//      node Struct.js <structfile>
//
//  Extracts:
//    * the list of files referenced by "FILE: " headers
//    * the USER REQUEST text (same extraction the `extract`
//      command uses)
//    * the reference-only file list
//    * the output format
//
//  Returns an object shaped exactly like a state produced by
//  the interactive flow, so it can be fed straight into
//  interactiveMode(initialState) - mirroring what `last` does
//  for a save flow: the FILE: paths are pre-selected and the
//  USER REQUEST is pre-filled in the multi-line prompt editor.
//
//  Purely additive: read-only helper. Does NOT touch any
//  existing behavior anywhere.
// ============================================================
async function extractStateFromStruct(structFilePath) {
    let content;

    try {
        content = await fs.readFile(structFilePath, 'utf8');
    } catch (err) {
        throw new Error(`Error reading struct file "${structFilePath}": ${err.message}`);
    }

    // Normalize line endings so the section markers always match
    // regardless of the platform the struct was written on.
    content = content.replace(/\r\n/g, '\n');

    // ----- FILE: headers (the per-file blocks inside the struct) -----
    const fileHeaderRegex = /^={50}\nFILE: (.+)\n={50}$/gm;
    const files = [];
    const seenFiles = new Set();
    let m;
    while ((m = fileHeaderRegex.exec(content)) !== null) {
        const p = m[1].trim();
        if (!p) continue;
        if (seenFiles.has(p)) continue;
        seenFiles.add(p);
        files.push(p);
    }

    // ----- USER REQUEST text (identical to `extract`) -----
    let userDemand = '';
    const marker = 'USER REQUEST: ';
    const markerIdx = content.indexOf(marker);
    if (markerIdx !== -1) {
        const afterMarker = content.slice(markerIdx + marker.length);
        const endMatch = afterMarker.match(/\n[-#!*=]{50,}/);
        let request = endMatch ? afterMarker.slice(0, endMatch.index) : afterMarker;
        request = request.replace(/\s+$/, '');
        userDemand = request;
    }

    // ----- Reference-only files -----
    const referenceOnly = [];
    const refRegex = /^\s*REFERENCE ONLY: (.+)$/gm;
    let r;
    while ((r = refRegex.exec(content)) !== null) {
        const p = r[1].trim();
        if (p && seenFiles.has(p)) referenceOnly.push(p);
    }

    // ----- Output format -----
    let outputFormat = 'tagged';
    if (/OUTPUT FORMAT: FULL CODE ONLY/.test(content)) {
        outputFormat = 'codeonly';
    } else if (/OUTPUT FORMAT: BOTH FULL FILES AND TAGGED/.test(content)) {
        outputFormat = 'both';
    } else if (/OUTPUT FORMAT: FULL FILES/.test(content)) {
        outputFormat = 'full';
    } else if (/OUTPUT FORMAT: TAGGED REPLACEMENTS/.test(content)) {
        outputFormat = 'tagged';
    }

    // Build a state object compatible with interactiveMode().
    const state = {
        version: 1,
        files,
        includeInstructions: true,
        userDemand,
        outputFormat,
        parsed: {},
        referenceOnly,
        deepthinkInstruction: false,
        deepthinkBudget: 4000,
        deepthinkStrategy: 'auto',
        deepthinkCustomStrategy: '',
        splitEnabled: false,
        splitMode: 'tokens',
        splitTokensPerPart: 27000,
        splitPartsCount: 5,
    };

    // When a USER REQUEST was found, reopen the multi-line prompt
    // editor pre-filled with it - exactly like `last` does for a
    // P (generate with request) flow. Cancelling the editor drops
    // into the browser with the FILE: paths still selected.
    if (userDemand) {
        state.promptFlow = { enabled: true, lastPrompt: userDemand };
    }

    return state;
}

// ============================================================
//  DIRECT RUNNER: split a struct file into multiple parts.
//
//  Usage:
//      node Struct.js split <structfile>
//      node Struct.js split <size_in_k> <structfile>
//      node Struct.js split -parts <count> <structfile>
//      node Struct.js split --parts <count> <structfile>
//
//  Behavior:
//      * Reads the struct file as UTF-8 text.
//      * Splits it into parts using the SAME split engine the
//        wizard uses (splitContentIntoParts) so the output is
//        byte-for-byte consistent with the wizard's split flow.
//      * Default target = 30k tokens per part.
//      * A numeric argument right before the struct file lets
//        you customize the target, expressed in THOUSANDS of
//        tokens: 10 -> 10.000, 30 -> 30.000, 50 -> 50.000, ...
//      * Alternatively, -parts <count> (or --parts <count>)
//        specifies the target NUMBER OF PARTS; the per-part
//        token target is derived from the actual total size
//        (same math as the wizard's splitMode === 'parts').
//      * Parts are written to ./struct_parts/struct_part_N.txt
//        (same layout as the wizard split). Part 1 is prepended
//        with the multi-part notice so the AI knows how many
//        parts to expect.
//
//  Purely additive: this does NOT touch the interactive flow,
//  the wizard, the generate flow, or any save/load behavior.
// ============================================================
async function splitStructFile(structFilePath, tokensPerPart = 27000) {
    let content;

    try {
        content = await fs.readFile(structFilePath, 'utf8');
    } catch (err) {
        console.error(`Error reading struct file "${structFilePath}": ${err.message}`);
        process.exit(1);
    }

    // Normalize line endings so the FILE: header regex in the
    // split engine always matches regardless of the writer's
    // platform.
    content = content.replace(/\r\n/g, '\n');

    const parts = splitContentIntoParts(content, tokensPerPart);

    const dirName = 'struct_parts';
    try {
        await fs.mkdir(dirName, { recursive: true });
    } catch (err) {
        console.error(`\nError creating directory "${dirName}": ${err.message}`);
        process.exit(1);
    }

    // Remove any stale struct_part_N.txt files so leftover parts
    // from a previous run with a different part count don't linger.
    try {
        const existing = await fs.readdir(dirName);
        for (const f of existing) {
            if (/^struct_part_\d+\.txt$/.test(f)) {
                try { await fs.unlink(path.join(dirName, f)); } catch { /* ignore */ }
            }
        }
    } catch { /* directory just created - nothing to clean */ }

    // Write each part. Part 1 gets the multi-part notice prepended -
    // exactly like the wizard's split flow does.
    for (let i = 0; i < parts.length; i++) {
        let partContent = parts[i].content;

        if (i === 0) {
            partContent = buildPartsNotice(parts.length) + partContent;
        }

        const partFileName = path.join(dirName, `struct_part_${i + 1}.txt`);
        await fs.writeFile(partFileName, partContent, 'utf8');

        const partTokens = estimateStructTokens(partContent);
        console.log(
            `  Part ${i + 1}/${parts.length}: ${partFileName} ` +
            `(${formatNumber(partTokens)} tokens)`
        );
    }

    console.log(`\nStruct split into ${parts.length} part(s) in: ${path.resolve(dirName)}`);
}

// ============================================================
//  DIRECT RUNNER: merge a struct_parts/ directory back into ONE
//  struct (the inverse of `split`).
//
//  Usage:
//      node Struct.js struct_parts/            -> merge and return to
//                                                 the prompt (P flow)
//                                                 or to the customize
//                                                 wizard when the struct
//                                                 came from one. Finishing
//                                                 the generation writes
//                                                 the parts AGAIN
//                                                 (struct_parts/), with
//                                                 the same part size.
//      node Struct.js struct_parts/ --single   -> same, but finishing the
//                                                 generation writes a
//                                                 single struct.txt
//                                                 (the old behavior)
//      node Struct.js struct_parts/ --file     -> only merge and write
//                                                 ./struct.txt, no
//                                                 interactive flow
//      node Struct.js struct_parts/ --file out.txt
//
//  Parts are joined in numeric order (struct_part_1, _2, ...).
//  The multi-part notice that `split` prepends to PART 1 is
//  removed, so the result is the original struct.
//
//  Purely additive: does NOT touch split, the wizard, the
//  generate flow, or any save/load behavior.
// ============================================================
async function readStructPartsDir(dirPath) {
    let names;
    try {
        names = await fs.readdir(dirPath);
    } catch {
        return null;
    }

    const found = [];
    for (const n of names) {
        const m = n.match(/^struct_part_(\d+)\.txt$/);
        if (m) found.push({ name: n, num: parseInt(m[1], 10) });
    }

    if (found.length === 0) return null;

    found.sort((a, b) => a.num - b.num);
    return found;
}

// `stats` (optional) receives `partTokens`: the token size of every
// part WITHOUT the notice, so the same part size can be reused.
async function mergeStructParts(dirPath, found, stats = null) {
    // Parts must be consecutive from 1 so nothing is silently lost.
    for (let i = 0; i < found.length; i++) {
        if (found[i].num !== i + 1) {
            throw new Error(`Missing part: expected struct_part_${i + 1}.txt in "${dirPath}".`);
        }
    }

    if (stats) stats.partTokens = [];

    let merged = '';
    for (let i = 0; i < found.length; i++) {
        let partContent = await fs.readFile(path.join(dirPath, found[i].name), 'utf8');
        partContent = partContent.replace(/\r\n/g, '\n');

        if (i === 0) {
            const notice = buildPartsNotice(found.length);
            if (partContent.startsWith(notice)) {
                partContent = partContent.slice(notice.length);
            } else {
                // Part count differs from the original split: strip the
                // notice block by its structure instead.
                partContent = partContent.replace(
                    /^={50}\nNOTICE: CODE IS SENT IN MULTIPLE PARTS\n={50}\n\n[\s\S]*?\n={50}\n\n/,
                    ''
                );
            }
        }

        if (stats) stats.partTokens.push(estimateStructTokens(partContent));

        merged += partContent;
    }

    return merged;
}

// Build the interactiveMode() state for a merged struct.
//   * Same shape `node Struct.js <structfile>` uses (P flow).
//   * If the struct came from the customize wizard, the state is
//     returned with `wizard.enabled` so the wizard reopens at its last
//     step with every answer restored:
//       1) exact restore from the saved "last" state when it is the
//          same struct (same files + same USER REQUEST) - this also
//          brings back the parser selections;
//       2) otherwise the options are detected from the struct text
//          (instructions, deep-think budget/strategy, reference-only,
//          output format). Parser selections cannot be recovered from
//          the text, so parsed files come back as normal files.
//   * Unless `singleMode`, generation is armed to write the parts
//     again (same size as the merged parts).
async function buildMergedPartsState(merged, stats, partsCount, singleMode) {
    const tmpMerged = path.join(os.tmpdir(), `merge_parts_${process.pid}.txt`);
    let state;
    try {
        await fs.writeFile(tmpMerged, merged, 'utf8');
        state = await extractStateFromStruct(tmpMerged);
    } finally {
        try { await fs.unlink(tmpMerged); } catch { /* ignore */ }
    }

    const content = merged.replace(/\r\n/g, '\n');

    let restored = false;
    const last = await loadLastState();
    if (
        last && last.wizard && last.wizard.enabled &&
        Array.isArray(last.files) &&
        typeof last.userDemand === 'string' &&
        last.userDemand.trim() === (state.userDemand || '').trim() &&
        last.files.length === state.files.length &&
        last.files.every(f => state.files.includes(f))
    ) {
        state = { ...last };
        delete state.promptFlow;
        restored = true;
    }

    if (!restored) {
        state.includeInstructions = /^AI INSTRUCTIONS$/m.test(content);

        let deep = false;
        if (/^DEEP THINKING INSTRUCTION$/m.test(content)) {
            deep = true;
            state.deepthinkInstruction = true;

            const bm = content.match(/\*\*\* HARD FLOOR: ([\d.,]+) TOKENS OF <thinking> CONTENT \*\*\*/);
            if (bm) {
                const b = parseInt(bm[1].replace(/[.,]/g, ''), 10);
                if (Number.isFinite(b) && b > 0) state.deepthinkBudget = b;
            }

            const strategyNames = {
                'AUTO': 'auto',
                'SOCRATIC': 'socratic',
                'ADVERSARIAL': 'adversarial',
                'DECOMPOSITION': 'decomposition',
                'INVARIANT-FOCUSED': 'invariant',
                'COUNTEREXAMPLE-HUNTING': 'counterexample',
                'CUSTOM': 'custom',
            };
            const sm = content.match(/REQUIRED STRATEGY \(the ONLY strategy to use in this block\):\n  ([A-Z-]+) /);
            if (sm && strategyNames[sm[1]]) state.deepthinkStrategy = strategyNames[sm[1]];

            if (state.deepthinkStrategy === 'custom') {
                const cm = content.match(/CUSTOM STRATEGY \(follow this exactly\)\n-{50}\n\n([\s\S]*?)\n\n-{50}\n/);
                if (cm) state.deepthinkCustomStrategy = cm[1];
            }
        }

        const parsedDetected = /^\s*PARSED FILE: /m.test(content);
        const customFlow =
            !state.includeInstructions ||
            deep ||
            parsedDetected ||
            state.referenceOnly.length > 0 ||
            state.outputFormat !== 'tagged';

        if (customFlow) {
            // Back to the customize wizard (not the P prompt editor).
            delete state.promptFlow;
            state.wizard = {
                enabled: true,
                lastRow: 'save',
                parseChoice: 'no',
                refChoice: state.referenceOnly.length > 0 ? 'yes' : 'no',
            };
        }
    }

    if (singleMode) {
        state.splitEnabled = false;
    } else {
        const tokens = (partsCount > 1 && stats && stats.partTokens && stats.partTokens.length > 0)
            ? Math.max(...stats.partTokens)
            : 27000;
        state.splitEnabled = true;
        state.splitMode = 'tokens';
        state.splitTokensPerPart = Math.max(1, tokens);
        state.splitPartsCount = partsCount;
        state.splitDefault = true;
    }

    return state;
}

// ============================================================
//  Main entry point
// ============================================================
async function main() {
    const args = process.argv.slice(2);

    if (args.length > 0) {
        // `node Struct.js --test` (alias: -test) -> run the self-test.
        // One general end-to-end test of the struct interface, using
        // THIS file itself as input. Exits with code 1 on any failure.
        // Additive: does NOT touch any other argument or flow.
        if (args[0] === '--test' || args[0] === '-test') {
            await runStructTest();
            return;
        }

        // `node Struct.js --token <file>` (aliases: -t, --t, -token) ->
        // print the estimated token count for one file.
        if (args[0] === '--token' || args[0] === '-t' || args[0] === '--t' || args[0] === '-token') {
            if (args.length < 2) {
                console.error('Usage: node Struct.js --token <file>');
                console.error('   or: node Struct.js -t <file>');
                process.exit(1);
            }
            const tokenFilePath = args[1];
            let tokenFileExists = true;
            try {
                await fs.access(tokenFilePath);
            } catch {
                tokenFileExists = false;
            }
            if (!tokenFileExists) {
                console.error(`File not found: ${tokenFilePath}`);
                process.exit(1);
            }
            const tokenCount = await getFileTokenCount(tokenFilePath);
            console.log(`${formatNumber(tokenCount)} tokens  (${tokenFilePath})`);
            return;
        }

        // `node Struct.js <struct_parts_dir> [--single] [--file [out]]` ->
        // merge the parts written by `split` back into one struct.
        //   (default)  return to the prompt / customize flow; finishing
        //              the generation writes the parts AGAIN.
        //   --single   same, but finishing writes a single struct.txt.
        //   --file     only merge and write ./struct.txt (or [out]).
        // Only triggers when a directory arg actually holds
        // struct_part_N.txt files, so every other argument keeps its
        // exact previous behavior.
        {
            const wantsFile = args.includes('--file');
            const wantsSingle = args.includes('--single') || args.includes('--struct');
            const plainArgs = args.filter(a => a !== '--file' && a !== '--single' && a !== '--struct');
            let partsDir = null;
            let partsFound = null;
            let outArg = null;

            for (const a of plainArgs) {
                if (partsDir === null) {
                    let isDir = false;
                    try { isDir = (await fs.stat(a)).isDirectory(); } catch { /* not a dir */ }
                    if (isDir) {
                        const f = await readStructPartsDir(a);
                        if (f) {
                            partsDir = a;
                            partsFound = f;
                            continue;
                        }
                    }
                }
                if (outArg === null) outArg = a;
            }

            if (partsDir !== null) {
                const mergeStats = {};
                let merged;
                try {
                    merged = await mergeStructParts(partsDir, partsFound, mergeStats);
                } catch (err) {
                    console.error(`Error: ${err.message}`);
                    process.exit(1);
                }

                if (wantsFile) {
                    const outName = outArg || 'struct.txt';
                    try {
                        await fs.writeFile(outName, merged, 'utf8');
                    } catch (err) {
                        console.error(`Error writing "${outName}": ${err.message}`);
                        process.exit(1);
                    }
                    console.log(`Merged ${partsFound.length} part(s) into: ${path.resolve(outName)}`);
                    console.log(`Tokens: ${formatNumber(estimateStructTokens(merged))}`);
                    return;
                }

                let mergedState;
                try {
                    mergedState = await buildMergedPartsState(merged, mergeStats, partsFound.length, wantsSingle);
                } catch (err) {
                    console.error(`Error: ${err.message}`);
                    process.exit(1);
                }

                if (mergedState.files.length === 0 && !mergedState.userDemand) {
                    console.error('Merged struct has no FILE: headers and no USER REQUEST.');
                    process.exit(1);
                }

                await interactiveMode(mergedState);
                return;
            }
        }

        // `node Struct.js extract <structfile>` -> direct runner that
        // extracts the USER REQUEST from a struct file into ./result.
        // Additive: does NOT touch the save/load flow below.
        if (args[0] === 'extract' || args[0] === '-e') {
            if (args.length < 2) {
                console.error('Usage: node Struct.js extract <structfile>');
                console.error('   or: node Struct.js -e <structfile>');
                process.exit(1);
            }
            await extractUserRequestFromStruct(args[1]);
            return;
        }

        // `node Struct.js split [size] <structfile>` -> split a struct
        // file into multiple parts.
        //   - No size:             default = 27k tokens per part.
        //   - With size:           the number is in THOUSANDS of tokens
        //                          (10 = 10k, 30 = 30k, 50 = 50k, ...).
        //   - With -parts/--parts: the number after the flag is the
        //                          target NUMBER OF PARTS (e.g. 2),
        //                          and the per-part target is derived
        //                          from the actual total file size.
        // Parts are written to ./struct_parts/struct_part_N.txt.
        // Additive: does NOT touch the save/load flow below.
        if (args[0] === 'split') {
            // Parse the optional -parts / --parts pair out of the args
            // (in any position). The remaining positional args follow
            // the existing layout:
            //   [<file>]           (default size)
            //   [<size_in_k>, <file>]
            let partsCount = null;
            const remaining = [];
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '-parts' || args[i] === '--parts') {
                    const next = args[i + 1];
                    const p = parseInt(next, 10);
                    if (next === undefined || !Number.isFinite(p) || p <= 0) {
                        console.error(`Invalid parts count: "${next}". Expected a positive number.`);
                        console.error('Usage: node Struct.js split <structfile>');
                        console.error('   or: node Struct.js split <size_in_k> <structfile>');
                        console.error('   or: node Struct.js split -parts <count> <structfile>');
                        process.exit(1);
                    }
                    partsCount = p;
                    i++; // skip the value
                    continue;
                }
                remaining.push(args[i]);
            }

            let tokensPerPart = 27000;
            let structFileArg = null;

            if (remaining.length === 1) {
                // struct split <structfile>  -> default size
                structFileArg = remaining[0];
            } else if (remaining.length === 2) {
                // struct split <size_in_k> <structfile>
                // (mutually exclusive with -parts - the two ways
                //  to describe the split target cannot be combined)
                if (partsCount !== null) {
                    console.error('Cannot combine -parts with a size argument.');
                    console.error('Usage: node Struct.js split <structfile>');
                    console.error('   or: node Struct.js split <size_in_k> <structfile>');
                    console.error('   or: node Struct.js split -parts <count> <structfile>');
                    process.exit(1);
                }
                const sizeInK = parseInt(remaining[0], 10);
                if (!Number.isFinite(sizeInK) || sizeInK <= 0) {
                    console.error(`Invalid split size: "${remaining[0]}". Expected a positive number (e.g. 10, 30, 50).`);
                    console.error('Usage: node Struct.js split <structfile>');
                    console.error('   or: node Struct.js split <size_in_k> <structfile>');
                    console.error('   or: node Struct.js split -parts <count> <structfile>');
                    process.exit(1);
                }
                tokensPerPart = sizeInK * 1000;
                structFileArg = remaining[1];
            } else {
                console.error('Usage: node Struct.js split <structfile>');
                console.error('   or: node Struct.js split <size_in_k> <structfile>');
                console.error('   or: node Struct.js split -parts <count> <structfile>');
                process.exit(1);
            }

            // If -parts was given, read the file to compute the
            // tokens-per-part target from the ACTUAL total size -
            // this is the exact same computation the wizard uses
            // when splitMode === 'parts' (see generateStruct).
            if (partsCount !== null) {
                let content;
                try {
                    content = await fs.readFile(structFileArg, 'utf8');
                } catch (err) {
                    console.error(`Error reading struct file "${structFileArg}": ${err.message}`);
                    process.exit(1);
                }
                content = content.replace(/\r\n/g, '\n');
                const totalTokens = estimateStructTokens(content);
                tokensPerPart = Math.max(1, Math.ceil(totalTokens / partsCount));
            }

            await splitStructFile(structFileArg, tokensPerPart);
            return;
        }

        // `node Struct.js -r` (or `--resume`) -> resume the LAST
        // IN-PROGRESS session. Unlike `last` (which returns to the
        // last COMPLETED generation), this returns to the exact point
        // where the previous run was interrupted: same selected
        // files, same wizard step, or same L-view (flow configuration)
        // state. Backed by the real-time struct_inprogress.json
        // updated throughout the interactive flow.
        if (args[0] === '-r' || args[0] === '--resume') {
            const inProgressState = await loadInProgressState();
            if (!inProgressState) {
                console.error('No in-progress session found. Start a session first.');
                process.exit(1);
            }
            await interactiveMode(inProgressState);
            return;
        }

        // `node Struct.js last` -> enter the interactive struct menu with
        // the files from the most recent generation pre-selected. If that
        // generation was a customize-wizard flow OR a P (generate with
        // request) flow, resume at the matching step with all answers
        // restored (including the last typed prompt text).
        if (args[0] === 'last') {
            const lastState = await loadLastState();
            if (!lastState) {
                console.error('No "last" state found. Run a generation first.');
                process.exit(1);
            }
            await interactiveMode(lastState);
            return;
        }

        // `node Struct.js <structfile>` -> detect a struct-generated
        // file (struct.txt or ANY file whose content looks like a
        // struct produced by this tool), rebuild a session state from
        // it, and open the interactive browser with the FILE: paths
        // pre-selected and the USER REQUEST pre-filled in the multi-
        // line prompt editor - the same way `extract` returns the
        // request, but inside the interactive flow.
        //
        // Purely additive: falls through unchanged when the arg is
        // not a struct file. In particular, a regular save name
        // stored in /tmp is NOT a file in cwd, so `fs.stat(args[0])`
        // fails here and execution continues to the save-name flow
        // below with the exact same behavior as before.
        try {
            const argStat = await fs.stat(args[0]);
            if (argStat.isFile() && await isStructGeneratedFile(args[0])) {
                const structState = await extractStateFromStruct(args[0]);

                if (structState.files.length === 0 && !structState.userDemand) {
                    console.error('Struct file has no FILE: headers and no USER REQUEST.');
                    process.exit(1);
                }

                await interactiveMode(structState);
                return;
            }
        } catch {
            // Not a readable file in cwd (likely a save name) - fall through.
        }

        const saveName = args[0];

        try {
            const state = await loadState(saveName);

            if (!state.files || state.files.length === 0) {
                console.error('No files found in save file.');
                process.exit(1);
            }

            // Regenerate exactly like the interactive flow, but using
            // the LATEST file contents on disk.
            await regenerateFromState(state);
        } catch (err) {
            console.error(`Error: ${err.message}`);
            process.exit(1);
        }
    } else {
        await interactiveMode();
    }
}

main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
