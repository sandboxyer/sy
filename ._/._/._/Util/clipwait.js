import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import readline from 'readline';
import { execSync } from 'child_process';
import SyPM from './../../../SyPM.js';

const execAsync = promisify(exec);

class ClipboardMonitor {
    constructor() {
        this.configDir = path.join(os.homedir(), '.clipboard-monitor');
        this.configPath = path.join(this.configDir, 'clipboard-config.json');
        this.outputPath = path.join(process.cwd(), 'result');
        this.lastClipboardContent = '';
        this.isMonitoring = false;
        this.isPaused = false;
        this.skipNextClipboardCheck = false;
        this.tagRestrictMode = false;
        this.config = {
            profiles: {},
            interval: 1000,
            defaultNewProfile: true
        };
        this.rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        // Background mode properties
        this.bgMode = false;
        this.originalRoot = process.cwd();
        this.currentRoot = process.cwd();
        this.trackerShellPid = null;
        this.trackerTty = null;
        this.trackerSessionId = null; // NEW
        this.lastTrackedDir = process.cwd();
        this.isBackgroundProcess = false;

        // Auto-pause-after-commands mode
        this.pauseAfterMode = false;
        // Auto-wait variant of pause-after (continue automatically, no manual resume)
        this.pauseAfterAutoMode = false;

        // Next-diff mode: after commands finish, the next clipboard content must be
        // different from the last one before it gets processed automatically.
        this.nextDiffMode = false;

        // Sync-paths mode (-s): header paths that are outside the current
        // directory are fixed to the similar path here, after asking.
        this.syncPathMode = false;
        // Content with the fixed paths, consumed by writeToFile (-s mode only).
        this.syncedContent = null;

        // Post-flow commands supplied as CLI args after the profile name.
        // Executed after the whole flow finishes, in the same directory.
        this.postCommands = [];
    }

    async question(query) {
        return new Promise(resolve => this.rl.question(query, resolve));
    }

    async ensureConfigDirectory() {
        try {
            await fs.mkdir(this.configDir, { recursive: true });
        } catch (error) {
            console.error('Error creating config directory:', error);
            throw error;
        }
    }

    async ensureDirectoryExists() {
        const dir = path.dirname(this.outputPath);
        try {
            await fs.mkdir(dir, { recursive: true });
        } catch (error) {
            console.error('Error creating directory:', error);
            throw error;
        }
    }

    async loadOrCreateConfig() {
        // Migrate old config from /tmp if exists
        const oldConfigDir = path.join(os.tmpdir(), 'clipboard-monitor');
        const oldConfigPath = path.join(oldConfigDir, 'clipboard-config.json');
        try {
            await fs.access(oldConfigPath);
            // Old config exists, check if new config already exists
            try {
                await fs.access(this.configPath);
                // New config exists, don't overwrite
            } catch (error) {
                if (error.code === 'ENOENT') {
                    // New config doesn't exist, copy old to new
                    await fs.mkdir(this.configDir, { recursive: true });
                    await fs.copyFile(oldConfigPath, this.configPath);
                    console.log(`✓ Migrated configuration from ${oldConfigPath} to ${this.configPath}`);
                }
            }
        } catch (error) {
            // Old config doesn't exist, ignore
        }

        try {
            await this.ensureConfigDirectory();
            const configData = await fs.readFile(this.configPath, 'utf8');
            this.config = { ...this.config, ...JSON.parse(configData) };
            delete this.config.activeProfile; // Remove legacy activeProfile
            console.log(`✓ Configuration loaded from ${this.configPath}`);
        } catch (error) {
            if (error.code === 'ENOENT') {
                await this.saveConfig();
                console.log(`✓ Default configuration created at ${this.configPath}`);
            } else {
                console.error('Error loading config:', error);
            }
        }

        // Ensure the persistent default "new" profile exists (unless disabled via config).
        if (this.config.defaultNewProfile !== false) {
            if (!this.config.profiles) this.config.profiles = {};
            if (!this.config.profiles.new) {
                this.config.profiles.new = {
                    outputFile: "result",
                    commands: [
                        "git restore .",
                        "codereplacer",
                        "bash install.sh -ru"
                    ],
                    defaultBg: true,
                    defaultTag: true,
                    defaultNotify: true
                };
                await this.saveConfig();
                console.log('✓ Default profile "new" created.');
            }
        }
    }

    async saveConfig() {
        try {
            await this.ensureConfigDirectory();
            await fs.writeFile(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
            console.log(`✓ Configuration saved to ${this.configPath}`);
        } catch (error) {
            console.error('Error saving config:', error);
        }
    }

    async waitForFileCreation(filePath, timeout = 10000) {
        const startTime = Date.now();
        let lastSize = -1;
        let stableCount = 0;
        
        while (Date.now() - startTime < timeout) {
            try {
                const stats = await fs.stat(filePath);
                if (stats.isFile() && stats.size > 0) {
                    if (stats.size === lastSize) {
                        stableCount++;
                        if (stableCount >= 3) {
                            return true;
                        }
                    } else {
                        lastSize = stats.size;
                        stableCount = 0;
                    }
                }
            } catch (error) {
                stableCount = 0;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
    }

    shellQuote(str) {
        return "'" + String(str).replace(/'/g, "'\\''") + "'";
    }

    filterShellNoise(text) {
        if (!text) return text;
        const lines = String(text).split('\n');
        const kept = lines.filter(line => {
            const l = line.trim();
            if (!l) return false;
            if (/cannot set terminal process group/i.test(l)) return false;
            if (/no job control in this shell/i.test(l)) return false;
            return true;
        });
        return kept.join('\n').trim();
    }

    // Runs a command with the default /bin/sh first (unchanged behavior for
    // everything that already works). If and only if it fails with "not found"
    // (e.g. the user's 'clip' shell function/alias), it retries through the
    // user's interactive shell so aliases/functions from their rc files work.
    async runCommandWithFallback(command) {
        try {
            return await execAsync(command);
        } catch (error) {
            const msg = ((error && error.stderr) || '') + ((error && error.message) || '');
            if (!/not found|command not found/i.test(msg)) {
                throw error;
            }
            return await this.runCommandViaInteractiveShell(command);
        }
    }

    async runCommandViaInteractiveShell(command) {
        const shell = process.env.SHELL || '/bin/bash';
        const scriptFile = path.join(
            os.tmpdir(),
            `clipwait-cmd-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`
        );
        await fs.writeFile(scriptFile, command, 'utf8');
        try {
            return await execAsync(`${this.shellQuote(shell)} -i ${this.shellQuote(scriptFile)}`);
        } finally {
            try { await fs.unlink(scriptFile); } catch (e) { /* ignore */ }
        }
    }

    async executeCommands(profile) {
        if (!profile.commands || profile.commands.length === 0) {
            console.log('No commands to execute');
            return true;
        }

        console.log('Waiting for file creation to complete...');
        const fileCreated = await this.waitForFileCreation(this.outputPath);
        
        if (!fileCreated) {
            console.error('✗ File was not created within timeout period');
            return false;
        }

        console.log(`✓ File confirmed created and stable: ${this.outputPath}`);
        console.log(`Executing ${profile.commands.length} command(s) sequentially...`);
        
        let allSucceeded = true;
        for (let i = 0; i < profile.commands.length; i++) {
            const command = profile.commands[i];
            console.log(`[${i + 1}/${profile.commands.length}] Executing: ${command}`);
            
            try {
                const { stdout, stderr } = await this.runCommandWithFallback(command);
                const cleanStdout = (stdout || '').trim();
                const cleanStderr = this.filterShellNoise(stderr);
                if (cleanStdout) {
                    console.log(`  Output: ${cleanStdout}`);
                }
                if (cleanStderr) {
                    console.log(`  Stderr: ${cleanStderr}`);
                }
                console.log(`  ✓ Command completed successfully`);
            } catch (error) {
                const cleanMessage = this.filterShellNoise(error.message) || error.message;
                console.error(`  ✗ Command failed: ${cleanMessage}`);
                allSucceeded = false;
                const continueExec = await this.question('  Continue with next commands? (y/n): ');
                if (continueExec.toLowerCase() !== 'y') {
                    console.log('  Stopping command execution.');
                    break;
                }
            }
        }
        return allSucceeded;
    }

    async executePostCommands() {
        if (!this.postCommands || this.postCommands.length === 0) return;
        const chain = this.postCommands.join(' && ');
        console.log(`\nExecuting post-flow commands: ${chain}`);
        const shell = process.env.SHELL || '/bin/bash';
        const scriptFile = path.join(
            os.tmpdir(),
            `clipwait-post-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sh`
        );
        await fs.writeFile(scriptFile, chain + '\n', 'utf8');
        const wasRaw = process.stdin.isRaw;
        if (wasRaw) {
            try { process.stdin.setRawMode(false); } catch (e) { /* ignore */ }
        }
        try {
            execSync(`${this.shellQuote(shell)} -i ${this.shellQuote(scriptFile)}`, { stdio: ['ignore', 'inherit', 'inherit'] });
            console.log('  ✓ Post-flow commands completed successfully');
        } catch (error) {
            console.error('  ✗ Post-flow commands failed');
        } finally {
            if (wasRaw) {
                try { process.stdin.setRawMode(true); } catch (e) { /* ignore */ }
            }
            try { await fs.unlink(scriptFile); } catch (e) { /* ignore */ }
        }
    }

    async getClipboardContent() {
        try {
            let command;
            
            if (process.platform === 'darwin') {
                command = 'pbpaste';
            } else if (process.platform === 'linux') {
                command = 'xclip -selection clipboard -o 2>/dev/null || xsel --clipboard --output 2>/dev/null';
            } else if (process.platform === 'win32') {
                command = 'powershell -command "Get-Clipboard"';
            } else {
                throw new Error(`Unsupported platform: ${process.platform}`);
            }

            const { stdout } = await execAsync(command);
            return stdout;
        } catch (error) {
            return '';
        }
    }

    async writeToFile(content) {
        try {
            const stats = await fs.stat(this.outputPath).catch(() => null);
            if (stats && stats.isDirectory()) {
                console.error(`Error: ${this.outputPath} is a directory, not a file`);
                return false;
            }
            
            await fs.writeFile(this.outputPath, content, 'utf8');
            if (this.syncedContent !== null) {
                await fs.writeFile(this.outputPath, this.syncedContent, 'utf8');
                this.syncedContent = null;
            }
            console.log(`[${new Date().toISOString()}] Clipboard content written to ${this.outputPath}`);
            return true;
        } catch (error) {
            console.error('Error writing to file:', error);
            return false;
        }
    }

    hasCodeReplacerTags(content) {
        const START = '[CODEREPLACER-START]';
        const END = '[/CODEREPLACER-END]';
        return content.includes(START) && content.includes(END);
    }

    isStructGeneratorInstruction(content) {
        const markers = [
            'AI INSTRUCTIONS',
            'USER REQUEST:',
            'OUTPUT FORMAT:',
            'CRITICAL PATH PRESERVATION ENFORCEMENT',
            'MANDATORY RULES:',
            'VERIFICATION CHECK:',
            'ORIGINAL size:',
            'Parsed size:',
            'PARSED FILE:',
            'REFERENCE ONLY:',
            'REFERENCE-ONLY FILES'
        ];
        
        const hasMarker = markers.some(marker => content.includes(marker));
        if (hasMarker) {
            return true;
        }
        
        const fileHeaderPattern = /={50,}\nFILE: .+\n={50,}/g;
        const fileHeaderMatches = content.match(fileHeaderPattern);
        if (fileHeaderMatches && fileHeaderMatches.length > 0) {
            return true;
        }
        
        const aiInstructionPattern = /={50,}\nAI INSTRUCTIONS\n={50,}/;
        if (aiInstructionPattern.test(content)) {
            return true;
        }
        
        const hasUserRequest = content.includes('USER REQUEST:');
        const hasOutputFormat = content.includes('OUTPUT FORMAT:');
        const hasInstructions = content.includes('AI INSTRUCTIONS');
        
        if ((hasUserRequest && hasOutputFormat) || (hasInstructions && hasUserRequest)) {
            return true;
        }
        
        return false;
    }

    validateCodeReplacerPaths(content) {
        const START = '[CODEREPLACER-START]';
        const END = '[/CODEREPLACER-END]';
        const basePath = this.currentRoot;

        let searchPos = 0;
        let foundAnyTag = false;

        while (true) {
            const startIdx = content.indexOf(START, searchPos);
            if (startIdx === -1) break;

            foundAnyTag = true;
            const endIdx = content.indexOf(END, startIdx + START.length);
            if (endIdx === -1) {
                console.error('✗ Validation error: Incomplete CODEREPLACER block detected.');
                return false;
            }

            const block = content.slice(startIdx, endIdx + END.length);
            const pathRegex = /PATH='([^']*)'/g;
            let match;
            while ((match = pathRegex.exec(block)) !== null) {
                const rawPath = match[1];
                const resolved = path.resolve(rawPath);
                const relative = path.relative(basePath, resolved);

                if (relative.startsWith('..') || path.isAbsolute(relative)) {
                    console.error(
                        `✗ Validation failed: PATH '${rawPath}' is outside the allowed directory '${basePath}'.`
                    );
                    return false;
                }
            }

            searchPos = endIdx + END.length;
        }

        return true;
    }

    // -s mode (Sync Paths): walks the header paths of the tag blocks. For each one it
    // calls visit(rawPath); when visit returns a string, that string replaces the path.
    // Returns the (possibly rewritten) content.
    mapHeaderPaths(content, visit) {
        const startTag = '[' + 'CODEREPLACER-START' + ']';
        const pathTag = 'PA' + 'TH=' + "'";
        let out = '';
        let pos = 0;
        while (true) {
            const startIdx = content.indexOf(startTag, pos);
            if (startIdx === -1) break;
            let i = startIdx + startTag.length;
            while (i < content.length && content.charCodeAt(i) <= 32) i++;
            if (!content.startsWith(pathTag, i)) {
                out += content.slice(pos, i);
                pos = i;
                continue;
            }
            const valueStart = i + pathTag.length;
            const valueEnd = content.indexOf("'", valueStart);
            if (valueEnd === -1) break;
            const rawPath = content.slice(valueStart, valueEnd);
            const replaced = visit(rawPath);
            out += content.slice(pos, valueStart) + (typeof replaced === 'string' ? replaced : rawPath);
            pos = valueEnd;
        }
        return out + content.slice(pos);
    }

    // -s mode (Sync Paths): finds the header paths that are outside the current
    // directory and the similar path of each one inside it. The previous base
    // (old root) is the part of the received path before the longest suffix that
    // already exists in the current directory.
    async findSimilarPathMap(content) {
        const result = { outside: [], oldRoot: null, pairs: [], unresolved: [] };
        const entries = [];
        this.mapHeaderPaths(content, (rawPath) => {
            if (result.outside.includes(rawPath)) return null;
            const resolved = path.resolve(rawPath);
            const relative = path.relative(this.currentRoot, resolved);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                result.outside.push(rawPath);
                entries.push({
                    rawPath: rawPath,
                    resolved: resolved,
                    segs: resolved.split(path.sep).filter(Boolean),
                    exact: null,
                    exactRoot: null
                });
            }
            return null;
        });
        if (entries.length === 0) return result;

        const exists = async (target) => {
            try {
                await fs.stat(target);
                return true;
            } catch (error) {
                return false;
            }
        };

        // 1) longest suffix of each received path that already exists in the current directory
        const votes = new Map();
        for (const entry of entries) {
            for (let k = 0; k < entry.segs.length; k++) {
                const target = path.join(this.currentRoot, ...entry.segs.slice(k));
                if (await exists(target)) {
                    entry.exact = target;
                    entry.exactRoot = path.sep + entry.segs.slice(0, k).join(path.sep);
                    votes.set(entry.exactRoot, (votes.get(entry.exactRoot) || 0) + 1);
                    break;
                }
            }
        }

        // 2) previous base = the old root that explains most of the paths
        let bestVotes = 0;
        for (const [root, count] of votes) {
            if (count > bestVotes) {
                bestVotes = count;
                result.oldRoot = root;
            }
        }

        // 3) similar path of each received path inside the current directory
        for (const entry of entries) {
            let target = null;
            if (result.oldRoot) {
                const rel = path.relative(result.oldRoot, entry.resolved);
                if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                    target = path.join(this.currentRoot, rel);
                }
            }
            if (!target && entry.exact) {
                target = entry.exact;
            }
            if (!target) {
                // New file: longest suffix (2+ segments) whose parent directory exists here
                for (let k = 0; k <= entry.segs.length - 2; k++) {
                    const candidate = path.join(this.currentRoot, ...entry.segs.slice(k));
                    if (await exists(path.dirname(candidate))) {
                        target = candidate;
                        break;
                    }
                }
            }
            if (target && !target.includes("'")) {
                result.pairs.push({ from: entry.rawPath, to: target });
            } else {
                result.unresolved.push(entry.rawPath);
            }
        }
        return result;
    }

    // -s mode (Sync Paths): rewrites the header paths using the mapping.
    rewriteCodeReplacerPaths(content, mapping) {
        return this.mapHeaderPaths(content, (rawPath) => (mapping.has(rawPath) ? mapping.get(rawPath) : null));
    }

    // -s mode (Sync Paths): rings the terminal bell and asks (every time paths differ).
    // Returns the content with the fixed paths, the same content when nothing differs,
    // or null when it must be skipped.
    async syncCodeReplacerPaths(content) {
        const info = await this.findSimilarPathMap(content);
        if (info.outside.length === 0) {
            return content;
        }

        process.stdout.write('\x07');
        console.log('🧭 Sync Paths (-s): the clipboard paths differ from the current directory.');
        console.log(`   Current directory: ${this.currentRoot}`);
        if (info.oldRoot) {
            console.log(`   Previous base:     ${info.oldRoot}`);
        }
        info.pairs.forEach(p => console.log(`   ${p.from}  ->  ${p.to}`));
        info.unresolved.forEach(p => console.log(`   ${p}  ->  (no similar path found here)`));

        if (info.unresolved.length > 0) {
            console.log('✗ Sync Paths: no similar path found for every path, nothing was changed.');
            return null;
        }

        const answer = await this.question('Apply the changes here, fixing the paths to the current directory? (y/n): ');
        if (answer.trim().toLowerCase() !== 'y') {
            console.log('✗ Sync Paths: skipped, nothing was changed.');
            return null;
        }

        console.log('✓ Sync Paths: paths fixed to the current directory.');
        return this.rewriteCodeReplacerPaths(content, new Map(info.pairs.map(p => [p.from, p.to])));
    }

    // Capture terminal info including session ID
    captureTerminalInfo() {
        const info = {
            myPid: process.pid,
            myPpid: process.ppid,
            tty: null,
            shellPid: null,
            sessionId: null
        };

        try {
            info.tty = execSync(`ps -o tty= -p ${info.myPid}`).toString().trim();
            
            let currentPid = info.myPpid;
            let attempts = 0;
            
            while (currentPid > 1 && attempts < 10) {
                try {
                    const procInfo = execSync(`ps -o comm= -p ${currentPid}`).toString().trim();
                    const ppid = parseInt(execSync(`ps -o ppid= -p ${currentPid}`).toString().trim());
                    const tty = execSync(`ps -o tty= -p ${currentPid}`).toString().trim();
                    
                    const shellNames = ['bash', 'zsh', 'sh', 'fish', 'ksh', 'tcsh', 'dash'];
                    if (shellNames.some(shell => procInfo.includes(shell))) {
                        info.shellPid = currentPid;
                        info.tty = tty;
                        info.sessionId = execSync(`ps -o sess= -p ${currentPid}`).toString().trim();
                        console.log(`✓ Found shell: PID ${currentPid} (${procInfo})`);
                        break;
                    }
                    
                    currentPid = ppid;
                    attempts++;
                } catch (error) {
                    break;
                }
            }
        } catch (error) {
            console.error('Error capturing terminal info:', error);
        }
        
        return info;
    }

    // Get current directory of tracked shell
    getShellCwd(pid) {
        try {
            return execSync(`readlink /proc/${pid}/cwd`).toString().trim();
        } catch (error) {
            return null;
        }
    }

    // Check if directory changed and update if needed
    async checkDirectoryChange() {
        if (!this.trackerShellPid && !this.trackerSessionId) {
            return;
        }

        // Dynamically find the active shell PID in the same session
        const activePid = await this.findActiveShellPid();
        if (activePid && activePid !== this.trackerShellPid) {
            console.log(`\n🔄 Active shell changed: ${this.trackerShellPid} → ${activePid}`);
            this.trackerShellPid = activePid;
        }

        if (!this.trackerShellPid) return;

        const newDir = this.getShellCwd(this.trackerShellPid);
        if (!newDir || newDir === this.lastTrackedDir) {
            return;
        }

        this.lastTrackedDir = newDir;
        console.log(`\n🔄 Terminal directory changed: ${newDir}`);

        // Check if new directory is the same as or inside the current root
        const relative = path.relative(this.currentRoot, newDir);
        const isInside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));

        if (isInside) {
            console.log('   Directory is inside current repo tree. Keeping current root.');
            return;
        }

        // Directory is outside current root - check if it's a NEW git repository
        console.log('   Directory is outside current repo. Checking for .git repository...');
        
        // Find nearest ancestor with .git
        let dir = newDir;
        let newRepoRoot = null;
        
        while (dir !== path.dirname(dir)) {
            try {
                const gitPath = path.join(dir, '.git');
                const stats = await fs.stat(gitPath);
                if (stats.isDirectory()) {
                    newRepoRoot = dir;
                    break;
                }
            } catch (e) {
                // .git not found, continue upward
            }
            dir = path.dirname(dir);
        }

        // Only update if we found a NEW .git repository different from current root
        if (newRepoRoot && newRepoRoot !== this.currentRoot) {
            console.log(`   📁 Found new git repository: ${newRepoRoot}`);
            console.log(`   Updating working directory from ${this.currentRoot} to ${newRepoRoot}`);
            
            this.currentRoot = newRepoRoot;
            
            // Update output path
            if (this.currentProfileName && this.config.profiles[this.currentProfileName]) {
                const profile = this.config.profiles[this.currentProfileName];
                const outputFile = profile.outputFile || this.currentProfileName;
                this.outputPath = path.join(newRepoRoot, outputFile);
                console.log(`   Output file path updated to: ${this.outputPath}`);
                await this.ensureDirectoryExists();
            }
        } else {
            console.log('   No new .git repository found. Keeping current root.');
        }
    }

    async checkClipboard() {
        if (this.isPaused) {
            return;
        }

        // Check directory change if in background mode
        if (this.bgMode && this.isBackgroundProcess) {
            await this.checkDirectoryChange();
        }
        
        const currentContent = await this.getClipboardContent();
        
        // If skipNextClipboardCheck is set (after resume from pause),
        // update lastClipboardContent to current content and clear the flag
        if (this.skipNextClipboardCheck) {
            this.lastClipboardContent = currentContent;
            this.skipNextClipboardCheck = false;
            console.log('✓ Current clipboard content skipped - waiting for new changes...');
            return;
        }
        
        if (currentContent && currentContent !== this.lastClipboardContent) {
            this.lastClipboardContent = currentContent;
            console.log('\n' + '='.repeat(60));
            console.log('New clipboard content detected!');

            if (this.tagRestrictMode) {
                if (this.isStructGeneratorInstruction(currentContent)) {
                    console.log('✗ Tag Restrict Mode: Content rejected (struct generator instruction detected).');
                    console.log('='.repeat(60) + '\n');
                    return;
                }
                
                if (!this.hasCodeReplacerTags(currentContent)) {
                    console.log('✗ Tag Restrict Mode: Content rejected (no CODEREPLACER tags found).');
                    console.log('='.repeat(60) + '\n');
                    return;
                }
                console.log('✓ Tag Restrict Mode: CODEREPLACER tags detected.');
            }

            this.syncedContent = null;
            if (this.syncPathMode) {
                const syncedContent = await this.syncCodeReplacerPaths(currentContent);
                if (syncedContent === null) {
                    console.log('='.repeat(60) + '\n');
                    return;
                }
                this.syncedContent = syncedContent !== currentContent ? syncedContent : null;
            }

            if (!this.validateCodeReplacerPaths(this.syncedContent !== null ? this.syncedContent : currentContent)) {
                console.log('✗ Clipboard content rejected due to path validation failure.');
                console.log('='.repeat(60) + '\n');
                return;
            }

            const writeSuccess = await this.writeToFile(currentContent);
            
            if (writeSuccess && this.currentProfileName) {
                const profile = this.config.profiles[this.currentProfileName];
                if (profile) {
                    const allCommandsFinished = await this.executeCommands(profile);
                    if (this.postCommands && this.postCommands.length > 0) {
                        await this.executePostCommands();
                    }
                    if (this.notifyMode && allCommandsFinished) {
                        this.sendCompletionSignal();
                    }
                    if (this.pauseAfterMode && allCommandsFinished) {
                        if (this.pauseAfterAutoMode) {
                            console.log('✓ Auto mode: monitoring continues, waiting for the next clipboard change...');
                        } else {
                            this.autoPauseAfterCommands();
                        }
                    }
                    if (this.nextDiffMode && allCommandsFinished) {
                        await this.armNextDiff();
                    }
                }
            }
            
            console.log('='.repeat(60) + '\n');
        }
    }

    autoPauseAfterCommands() {
        if (this.isPaused) {
            return;
        }
        this.isPaused = true;
        console.log('\n⏸️  Auto-paused after commands finished - Press P to resume');
    }

    async armNextDiff() {
        // After the profile commands finish, we wait for a clipboard content
        // that is DIFFERENT from the last one that was actually processed.
        //
        // IMPORTANT: we must NOT re-baseline to whatever is currently in the
        // clipboard. If the user copied the next content while the commands
        // were still running, re-baselining would silently swallow it and
        // force the user to copy a second time. Keeping lastClipboardContent
        // as the last processed content guarantees the very next new
        // clipboard is picked up on the first check (no "copy twice").
        //
        // The "same as the previously ignored content" case is handled
        // naturally: if the clipboard still holds the last processed content,
        // it keeps being ignored because it equals lastClipboardContent.
        const currentContent = await this.getClipboardContent();
        if (currentContent === this.lastClipboardContent) {
            console.log('✓ Next-Diff mode: waiting for clipboard content different from the last...');
        } else {
            console.log('✓ Next-Diff mode: new clipboard content already present, it will be processed on the next check...');
        }
    }

    async showProfiles() {
        console.log('\n' + '='.repeat(60));
        console.log('Available Profiles:');
        console.log('='.repeat(60));
        const profiles = Object.keys(this.config.profiles);
        if (profiles.length === 0) {
            console.log('No profiles configured yet.');
            return;
        }
        profiles.forEach((name, index) => {
            const profile = this.config.profiles[name];
            console.log(`\n${index + 1}. ${name}`);
            console.log(`   Output file: ${profile.outputFile || name}`);
            console.log(`   Commands: ${profile.commands.length}`);
            const defaultFlags = [];
            if (profile.defaultBg) defaultFlags.push('bg');
            if (profile.defaultTag) defaultFlags.push('tag');
            if (profile.defaultNotify) defaultFlags.push('notify');
            if (profile.defaultPauseAfter) defaultFlags.push(profile.defaultPauseAfterAuto ? 'pause-after-auto' : 'pause-after');
            if (profile.defaultNextDiff) defaultFlags.push('next-diff');
            if (profile.defaultCleanTerminal) defaultFlags.push('clean-terminal');
            console.log(`   Default flags: ${defaultFlags.length > 0 ? defaultFlags.join(', ') : 'none'}`);
            profile.commands.forEach((cmd, cmdIndex) => {
                console.log(`     ${cmdIndex + 1}. ${cmd}`);
            });
        });
        console.log('='.repeat(60));
    }

    async addProfile() {
        console.log('\n=== Add New Profile ===');
        const name = await this.question('Profile name: ');
        
        if (!name || this.config.profiles[name]) {
            console.log('Invalid or duplicate profile name.');
            return;
        }
        
        const outputFile = await this.question(`Output file name (default: ${name}): `) || name;
        const commands = [];
        
        console.log('Enter commands (one per line, empty line to finish):');
        while (true) {
            const command = await this.question(`Command ${commands.length + 1}: `);
            if (!command) break;
            commands.push(command);
        }
        
        // Ask about default flags
        const defaultBg = (await this.question('Enable --bg by default? (y/n): ')).toLowerCase() === 'y';
        const defaultTag = (await this.question('Enable --tag by default? (y/n): ')).toLowerCase() === 'y';
        const defaultNotify = (await this.question('Enable --notify by default? (y/n): ')).toLowerCase() === 'y';
        const defaultPauseAfter = (await this.question('Enable --pause-after by default? (y/n): ')).toLowerCase() === 'y';
        let defaultPauseAfterAuto = false;
        if (defaultPauseAfter) {
            defaultPauseAfterAuto = (await this.question('  Use auto-wait mode for --pause-after (continue automatically without pressing P)? (y/n): ')).toLowerCase() === 'y';
        }
        const defaultNextDiff = (await this.question('Enable --next-diff by default? (y/n): ')).toLowerCase() === 'y';
        const defaultCleanTerminal = (await this.question('Clean terminal processes before commands (background mode only)? (y/n): ')).toLowerCase() === 'y';

        this.config.profiles[name] = {
            outputFile,
            commands,
            defaultBg,
            defaultTag,
            defaultNotify,
            defaultPauseAfter,
            defaultPauseAfterAuto,
            defaultNextDiff,
            defaultCleanTerminal
        };
        
        await this.saveConfig();
        console.log(`✓ Profile "${name}" added successfully.`);
    }

    async editProfile() {
        await this.showProfiles();
        const name = await this.question('\nProfile name to edit: ');
        
        if (!this.config.profiles[name]) {
            console.log('Profile not found.');
            return;
        }
        
        console.log(`\nEditing profile: ${name}`);
        console.log('Press Enter to keep current value.');
        
        const currentOutputFile = this.config.profiles[name].outputFile || name;
        const outputFile = await this.question(`Output file name (${currentOutputFile}): `);
        if (outputFile) {
            this.config.profiles[name].outputFile = outputFile;
        }

        // Edit default flags
        const currentBg = this.config.profiles[name].defaultBg || false;
        const bgInput = await this.question(`Enable --bg by default? (current: ${currentBg ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (bgInput.toLowerCase() === 'y') this.config.profiles[name].defaultBg = true;
        else if (bgInput.toLowerCase() === 'n') this.config.profiles[name].defaultBg = false;

        const currentTag = this.config.profiles[name].defaultTag || false;
        const tagInput = await this.question(`Enable --tag by default? (current: ${currentTag ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (tagInput.toLowerCase() === 'y') this.config.profiles[name].defaultTag = true;
        else if (tagInput.toLowerCase() === 'n') this.config.profiles[name].defaultTag = false;

        const currentNotify = this.config.profiles[name].defaultNotify || false;
        const notifyInput = await this.question(`Enable --notify by default? (current: ${currentNotify ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (notifyInput.toLowerCase() === 'y') this.config.profiles[name].defaultNotify = true;
        else if (notifyInput.toLowerCase() === 'n') this.config.profiles[name].defaultNotify = false;

        const currentPauseAfter = this.config.profiles[name].defaultPauseAfter || false;
        const pauseAfterInput = await this.question(`Enable --pause-after by default? (current: ${currentPauseAfter ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (pauseAfterInput.toLowerCase() === 'y') this.config.profiles[name].defaultPauseAfter = true;
        else if (pauseAfterInput.toLowerCase() === 'n') this.config.profiles[name].defaultPauseAfter = false;

        if (this.config.profiles[name].defaultPauseAfter) {
            const currentPauseAfterAuto = this.config.profiles[name].defaultPauseAfterAuto || false;
            const pauseAfterAutoInput = await this.question(`Use auto-wait mode for --pause-after (no need to press P)? (current: ${currentPauseAfterAuto ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
            if (pauseAfterAutoInput.toLowerCase() === 'y') this.config.profiles[name].defaultPauseAfterAuto = true;
            else if (pauseAfterAutoInput.toLowerCase() === 'n') this.config.profiles[name].defaultPauseAfterAuto = false;
        } else {
            this.config.profiles[name].defaultPauseAfterAuto = false;
        }

        const currentNextDiff = this.config.profiles[name].defaultNextDiff || false;
        const nextDiffInput = await this.question(`Enable --next-diff by default? (current: ${currentNextDiff ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (nextDiffInput.toLowerCase() === 'y') this.config.profiles[name].defaultNextDiff = true;
        else if (nextDiffInput.toLowerCase() === 'n') this.config.profiles[name].defaultNextDiff = false;

        const currentCleanTerminal = this.config.profiles[name].defaultCleanTerminal || false;
        const cleanTerminalInput = await this.question(`Clean terminal processes before commands (background mode only)? (current: ${currentCleanTerminal ? 'yes' : 'no'}) [y/n/Enter to keep]: `);
        if (cleanTerminalInput.toLowerCase() === 'y') this.config.profiles[name].defaultCleanTerminal = true;
        else if (cleanTerminalInput.toLowerCase() === 'n') this.config.profiles[name].defaultCleanTerminal = false;
        
        console.log('Current commands:');
        this.config.profiles[name].commands.forEach((cmd, index) => {
            console.log(`  ${index + 1}. ${cmd}`);
        });
        
        const addCommands = await this.question('Do you want to add commands after the existing ones? (y/n): ');
        if (addCommands.toLowerCase() === 'y') {
            const newCommands = [];
            console.log('Enter new commands (one per line, empty line to finish):');
            while (true) {
                const command = await this.question(`New command ${newCommands.length + 1}: `);
                if (!command) break;
                newCommands.push(command);
            }
            this.config.profiles[name].commands = this.config.profiles[name].commands.concat(newCommands);
            console.log(`✓ ${newCommands.length} command(s) appended.`);
        }

        const insertCommands = await this.question('Do you want to insert commands at a specific position? (y/n): ');
        if (insertCommands.toLowerCase() === 'y') {
            const total = this.config.profiles[name].commands.length;
            const positionInput = await this.question('Insert at position (e.g., "23" = after command 2, before command 3; use "0" for the beginning): ');
            const cleaned = (positionInput || '').trim().replace(/[^0-9]/g, '');
            let insertIndex;
            if (cleaned.length === 0) {
                console.log('Invalid position input. Defaulting to end (append).');
                insertIndex = this.config.profiles[name].commands.length;
            } else {
                // For "23", the "after" position is the first digit.
                // For a single number "2", it also means "after command 2".
                const afterPos = parseInt(cleaned[0], 10);
                insertIndex = afterPos;
                if (insertIndex < 0) insertIndex = 0;
                if (insertIndex > total) insertIndex = total;
            }
            const insertedCommands = [];
            console.log('Enter new commands to insert (one per line, empty line to finish):');
            while (true) {
                const command = await this.question(`Insert command ${insertedCommands.length + 1}: `);
                if (!command) break;
                insertedCommands.push(command);
            }
            if (insertedCommands.length > 0) {
                this.config.profiles[name].commands.splice(insertIndex, 0, ...insertedCommands);
                console.log(`✓ ${insertedCommands.length} command(s) inserted at position ${insertIndex + 1}.`);
            } else {
                console.log('No commands entered. Nothing inserted.');
            }
        }
        
        await this.saveConfig();
        console.log(`✓ Profile "${name}" updated successfully.`);
    }

    async deleteProfile() {
        await this.showProfiles();
        const name = await this.question('\nProfile name to delete: ');
        
        if (!this.config.profiles[name]) {
            console.log('Profile not found.');
            return;
        }
        
        const confirm = await this.question(`Are you sure you want to delete profile "${name}"? (y/n): `);
        if (confirm.toLowerCase() === 'y') {
            delete this.config.profiles[name];
            await this.saveConfig();
            console.log(`✓ Profile "${name}" deleted successfully.`);
        }
    }

    async duplicateProfile() {
        await this.showProfiles();
        const sourceName = await this.question('\nSource profile name to duplicate: ');
        if (!this.config.profiles[sourceName]) {
            console.log('Source profile not found.');
            return;
        }
        const newName = await this.question('New profile name: ');
        if (!newName || this.config.profiles[newName]) {
            console.log('Invalid or duplicate new profile name.');
            return;
        }
        // Deep copy the source profile
        const sourceProfile = this.config.profiles[sourceName];
        this.config.profiles[newName] = {
            outputFile: sourceProfile.outputFile,
            commands: [...sourceProfile.commands],
            defaultBg: sourceProfile.defaultBg,
            defaultTag: sourceProfile.defaultTag,
            defaultNotify: sourceProfile.defaultNotify,
            defaultPauseAfter: sourceProfile.defaultPauseAfter,
            defaultPauseAfterAuto: sourceProfile.defaultPauseAfterAuto,
            defaultNextDiff: sourceProfile.defaultNextDiff,
            defaultCleanTerminal: sourceProfile.defaultCleanTerminal
        };
        await this.saveConfig();
        console.log(`✓ Profile "${sourceName}" duplicated as "${newName}".`);
    }

    async manageProfiles() {
        while (true) {
            console.log('\n' + '='.repeat(60));
            console.log('Profile Management');
            console.log('='.repeat(60));
            console.log('1. Show profiles');
            console.log('2. Add new profile');
            console.log('3. Edit profile');
            console.log('4. Duplicate profile');
            console.log('5. Delete profile');
            console.log('6. Back to main menu');
            
            const choice = await this.question('\nSelect option: ');
            
            switch (choice) {
                case '1':
                    await this.showProfiles();
                    break;
                case '2':
                    await this.addProfile();
                    break;
                case '3':
                    await this.editProfile();
                    break;
                case '4':
                    await this.duplicateProfile();
                    break;
                case '5':
                    await this.deleteProfile();
                    break;
                case '6':
                    return;
                default:
                    console.log('Invalid option.');
            }
        }
    }

    togglePause() {
        this.isPaused = !this.isPaused;
        if (this.isPaused) {
            console.log('\n⏸️  Monitoring PAUSED - Press P to resume');
        } else {
            console.log('\n▶️  Monitoring RESUMED - current clipboard will be ignored, waiting for new changes...');
            // When resuming from pause, skip the current clipboard content
            // and only process new clipboard changes after resume
            this.skipNextClipboardCheck = true;
        }
    }

    async startMonitoring(profileName, isBackground = false) {
        this.isBackgroundProcess = isBackground;
        
        if (profileName && this.config.profiles[profileName]) {
            this.currentProfileName = profileName;
            this.outputPath = path.join(this.currentRoot, this.config.profiles[profileName].outputFile || profileName);
        } else {
            console.error(`✗ Profile "${profileName}" not found.`);
            return false;
        }
        
        await this.ensureDirectoryExists();
        // Skip initial clipboard content - only process changes after monitoring starts
        this.lastClipboardContent = await this.getClipboardContent();
        this.isMonitoring = true;
        this.isPaused = false;
        
        const activeProfile = this.config.profiles[this.currentProfileName];
        
        console.log('\n' + '='.repeat(60));
        console.log('Clipboard Monitor Started');
        console.log('='.repeat(60));
        console.log(`Active profile: ${this.currentProfileName}`);
        console.log(`Output file: ${this.outputPath}`);
        console.log(`Commands to execute: ${activeProfile.commands.length}`);
        console.log('ℹ️  Current clipboard content will be ignored - waiting for new changes...');
        if (this.tagRestrictMode) {
            console.log('🔒 TAG RESTRICT MODE: Only content with CODEREPLACER tags will be processed');
            console.log('   (Struct generator instructions will be ignored)');
        }
        if (this.pauseAfterMode) {
            if (this.pauseAfterAutoMode) {
                console.log('⏸️  AUTO-WAIT AFTER COMMANDS: monitoring continues automatically after commands finish');
            } else {
                console.log('⏸️  AUTO-PAUSE AFTER COMMANDS: monitoring pauses after all commands finish');
            }
        }
        if (this.nextDiffMode) {
            console.log('🔁 NEXT-DIFF MODE: After commands finish, only clipboard content different from the last will be processed');
        }
        if (this.bgMode && isBackground) {
            console.log('🔍 BACKGROUND TRACKING: Directory changes will be monitored');
            console.log(`   Current root: ${this.currentRoot}`);
            if (this.trackerShellPid) {
                console.log(`   Tracking shell PID: ${this.trackerShellPid}`);
            }
        }
        if (this.syncPathMode) {
            console.log('🧭 SYNC PATHS MODE (-s): header paths that differ from the current directory will be fixed after asking');
        }
        console.log('Press P to pause/resume monitoring');
        console.log('Press Ctrl+C to stop monitoring...');
        console.log('='.repeat(60) + '\n');
        
        while (this.isMonitoring) {
            await this.checkClipboard();
            await new Promise(resolve => setTimeout(resolve, this.config.interval));
        }
        return true;
    }

    // Dynamically find the active shell PID in the same session
    async findActiveShellPid() {
        if (!this.trackerSessionId) return this.trackerShellPid;

        const shellNames = ['bash', 'zsh', 'sh', 'fish', 'ksh', 'tcsh', 'dash'];
        let highestPid = null;

        try {
            const procDirs = await fs.readdir('/proc');
            for (const dir of procDirs) {
                if (!/^\d+$/.test(dir)) continue;
                const pid = parseInt(dir, 10);
                try {
                    const comm = (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
                    if (!shellNames.some(shell => comm.includes(shell))) continue;

                    // Read session ID from /proc/<pid>/stat (field 6)
                    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
                    const statParts = stat.split(' ');
                    // Fields: pid (0), comm (1), state (2), ppid (3), pgrp (4), session (5), ...
                    const sessionId = statParts[5]; // session is field 6 (0-indexed 5)
                    if (sessionId === this.trackerSessionId) {
                        if (highestPid === null || pid > highestPid) {
                            highestPid = pid;
                        }
                    }
                } catch (e) {
                    // Ignore processes that disappear
                }
            }
        } catch (e) {
            // Ignore /proc read errors
        }

        return highestPid || this.trackerShellPid;
    }

    // Create background process script
    createBackgroundScript(profileName, tagMode, shellPid, tty, sessionId, bgToken, notifyMode = false, pauseAfterMode = false, pauseAfterAutoMode = false, nextDiffMode = false, postCommands = []) {
        return `
import { exec } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';

const execAsync = promisify(exec);

const BG_TOKEN = '${bgToken}';
const METADATA_PATH = path.join(os.tmpdir(), 'clipboard-monitor', 'bg-processes.json');

class BackgroundClipboardMonitor {
    constructor() {
        this.configDir = path.join(os.homedir(), '.clipboard-monitor');
        this.configPath = path.join(this.configDir, 'clipboard-config.json');
        this.outputPath = path.join(process.cwd(), 'result');
        this.lastClipboardContent = '';
        this.isMonitoring = true;
        this.isPaused = false;
        this.tagRestrictMode = ${tagMode};
        this.config = {
            profiles: {},
            interval: 1000
        };
        this.originalRoot = process.cwd();
        this.currentRoot = process.cwd();
        this.trackerShellPid = ${shellPid};
        this.trackerTty = '${tty || ''}';
        this.trackerSessionId = '${sessionId || ''}';
        this.lastTrackedDir = process.cwd();
        this.notifyMode = ${notifyMode};
        this.pauseAfterMode = ${pauseAfterMode};
        this.pauseAfterAutoMode = ${pauseAfterAutoMode};
        this.nextDiffMode = ${nextDiffMode};
        this.syncPathMode = ${this.syncPathMode};
        this.syncedContent = null;
        this.postCommands = ${JSON.stringify(postCommands || [])};
        this.stoppedShellPid = null;
        process.on('exit', () => {
            if (this.stoppedShellPid) {
                try { process.kill(this.stoppedShellPid, 'SIGCONT'); } catch (e) { /* ignore */ }
            }
        });
        this.profileName = '${profileName || ''}';
        
        this.logFile = path.join(os.homedir(), '.clipboard-monitor', 'clipwait-bg-' + BG_TOKEN + '.log');
    }
    
    log(message) {
        const timestamp = new Date().toISOString();
        const logEntry = timestamp + ' - ' + message;
        console.log(logEntry);
        
        try {
            fs.appendFile(this.logFile, logEntry + '\\n', 'utf8');
        } catch (error) {
            // Ignore logging errors
        }
    }
    
    async loadConfig() {
        try {
            const configData = await fs.readFile(this.configPath, 'utf8');
            this.config = { ...this.config, ...JSON.parse(configData) };
            delete this.config.activeProfile; // Remove legacy activeProfile
            this.log('✓ Configuration loaded');
        } catch (error) {
            this.log('✗ Error loading config: ' + error.message);
        }
    }
    
    async getClipboardContent() {
        try {
            let command;
            
            if (process.platform === 'darwin') {
                command = 'pbpaste';
            } else if (process.platform === 'linux') {
                command = 'xclip -selection clipboard -o 2>/dev/null || xsel --clipboard --output 2>/dev/null';
            } else if (process.platform === 'win32') {
                command = 'powershell -command "Get-Clipboard"';
            } else {
                return '';
            }

            const { stdout } = await execAsync(command);
            return stdout;
        } catch (error) {
            return '';
        }
    }
    
    async writeToFile(content) {
        try {
            const stats = await fs.stat(this.outputPath).catch(() => null);
            if (stats && stats.isDirectory()) {
                this.log('✗ Error: ' + this.outputPath + ' is a directory');
                return false;
            }
            
            await fs.writeFile(this.outputPath, content, 'utf8');
            if (this.syncedContent !== null) {
                await fs.writeFile(this.outputPath, this.syncedContent, 'utf8');
                this.syncedContent = null;
            }
            this.log('✓ Clipboard content written to ' + this.outputPath);
            return true;
        } catch (error) {
            this.log('✗ Error writing to file: ' + error.message);
            return false;
        }
    }
    
    hasCodeReplacerTags(content) {
        const START = '[CODEREPLACER-START]';
        const END = '[/CODEREPLACER-END]';
        return content.includes(START) && content.includes(END);
    }
    
    isStructGeneratorInstruction(content) {
        const markers = [
            'AI INSTRUCTIONS',
            'USER REQUEST:',
            'OUTPUT FORMAT:',
            'CRITICAL PATH PRESERVATION ENFORCEMENT',
            'MANDATORY RULES:',
            'VERIFICATION CHECK:',
            'ORIGINAL size:',
            'Parsed size:',
            'PARSED FILE:',
            'REFERENCE ONLY:',
            'REFERENCE-ONLY FILES'
        ];
        
        const hasMarker = markers.some(marker => content.includes(marker));
        if (hasMarker) return true;
        
        const fileHeaderPattern = /={50,}\\nFILE: .+\\n={50,}/g;
        const fileHeaderMatches = content.match(fileHeaderPattern);
        if (fileHeaderMatches && fileHeaderMatches.length > 0) return true;
        
        const aiInstructionPattern = /={50,}\\nAI INSTRUCTIONS\\n={50,}/;
        if (aiInstructionPattern.test(content)) return true;
        
        const hasUserRequest = content.includes('USER REQUEST:');
        const hasOutputFormat = content.includes('OUTPUT FORMAT:');
        const hasInstructions = content.includes('AI INSTRUCTIONS');
        
        if ((hasUserRequest && hasOutputFormat) || (hasInstructions && hasUserRequest)) return true;
        
        return false;
    }
    
    validateCodeReplacerPaths(content) {
        const START = '[CODEREPLACER-START]';
        const END = '[/CODEREPLACER-END]';
        const basePath = this.currentRoot;
        
        let searchPos = 0;
        
        while (true) {
            const startIdx = content.indexOf(START, searchPos);
            if (startIdx === -1) break;
            
            const endIdx = content.indexOf(END, startIdx + START.length);
            if (endIdx === -1) {
                this.log('✗ Validation error: Incomplete CODEREPLACER block');
                return false;
            }
            
            const block = content.slice(startIdx, endIdx + END.length);
            const pathRegex = /PATH='([^']*)'/g;
            let match;
            while ((match = pathRegex.exec(block)) !== null) {
                const rawPath = match[1];
                const resolved = path.resolve(rawPath);
                const relative = path.relative(basePath, resolved);
                
                if (relative.startsWith('..') || path.isAbsolute(relative)) {
                    this.log('✗ Validation failed: PATH ' + rawPath + ' is outside ' + basePath);
                    return false;
                }
            }
            
            searchPos = endIdx + END.length;
        }
        
        return true;
    }
    
    async findActiveShellPid() {
        if (!this.trackerSessionId) return this.trackerShellPid;

        const shellNames = ['bash', 'zsh', 'sh', 'fish', 'ksh', 'tcsh', 'dash'];
        let highestPid = null;

        try {
            const procDirs = await fs.readdir('/proc');
            for (const dir of procDirs) {
                if (!/^\\d+$/.test(dir)) continue;
                const pid = parseInt(dir, 10);
                try {
                    const comm = (await fs.readFile('/proc/' + pid + '/comm', 'utf8')).trim();
                    if (!shellNames.some(shell => comm.includes(shell))) continue;

                    const stat = await fs.readFile('/proc/' + pid + '/stat', 'utf8');
                    const statParts = stat.split(' ');
                    const sessionId = statParts[5];
                    if (sessionId === this.trackerSessionId) {
                        if (highestPid === null || pid > highestPid) {
                            highestPid = pid;
                        }
                    }
                } catch (e) {
                    // Ignore
                }
            }
        } catch (e) {
            // Ignore
        }

        return highestPid || this.trackerShellPid;
    }

    getShellCwd(pid) {
        try {
            return execSync('readlink /proc/' + pid + '/cwd').toString().trim();
        } catch (error) {
            return null;
        }
    }

    async updateMetadataActivity(type, value) {
        try {
            const data = JSON.parse(await fs.readFile(METADATA_PATH, 'utf8'));
            const proc = data.processes?.find(p => p.bgToken === BG_TOKEN);
            if (proc) {
                proc.lastActivityAt = new Date().toISOString();
                if (type === 'directory') {
                    proc.lastTrackedDirs = proc.lastTrackedDirs || [];
                    proc.lastTrackedDirs.unshift(value);
                    if (proc.lastTrackedDirs.length > 3) {
                        proc.lastTrackedDirs = proc.lastTrackedDirs.slice(0, 3);
                    }
                } else if (type === 'command') {
                    proc.executedCommands = proc.executedCommands || [];
                    proc.executedCommands.unshift(value);
                    if (proc.executedCommands.length > 5) {
                        proc.executedCommands = proc.executedCommands.slice(0, 5);
                    }
                }
                await fs.writeFile(METADATA_PATH, JSON.stringify(data, null, 2), 'utf8');
            }
        } catch (error) {
            // Ignore metadata update errors
        }
    }
    
    async checkDirectoryChange() {
        const activePid = await this.findActiveShellPid();
        if (activePid && activePid !== this.trackerShellPid) {
            if (!this.syncPathMode || !(await this.shellExists(this.trackerShellPid))) {
                this.log('🔄 Active shell changed: ' + this.trackerShellPid + ' → ' + activePid);
                this.trackerShellPid = activePid;
            }
        }

        if (!this.trackerShellPid) return;

        const newDir = this.getShellCwd(this.trackerShellPid);
        if (!newDir || newDir === this.lastTrackedDir) return;
        
        this.lastTrackedDir = newDir;
        this.log('🔄 Terminal directory changed: ' + newDir);
        await this.updateMetadataActivity('directory', newDir);

        // -s mode: the base directory is decided only from the terminal's foreground
        // shell when a question is asked, so this tracker must not change it.
        if (this.syncPathMode) return;
        
        // Check if new directory is inside the current root
        const relative = path.relative(this.currentRoot, newDir);
        const isInside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
        
        if (isInside) {
            this.log('   Directory is inside current repo tree. Keeping current root.');
            return;
        }
        
        // Directory is outside current root - check if it's a NEW git repository
        this.log('   Directory is outside current repo. Checking for .git repository...');
        
        // Find nearest ancestor with .git
        let dir = newDir;
        let newRepoRoot = null;
        
        while (dir !== path.dirname(dir)) {
            try {
                const gitPath = path.join(dir, '.git');
                const stats = await fs.stat(gitPath);
                if (stats.isDirectory()) {
                    newRepoRoot = dir;
                    break;
                }
            } catch (e) {
                // .git not found, continue upward
            }
            dir = path.dirname(dir);
        }
        
        // Only update if we found a NEW .git repository different from current root
        if (newRepoRoot && newRepoRoot !== this.currentRoot) {
            this.log('📁 Found new git repository: ' + newRepoRoot);
            this.log('   Updating working directory from ' + this.currentRoot + ' to ' + newRepoRoot);
            
            this.currentRoot = newRepoRoot;
            
            if (this.profileName && this.config.profiles[this.profileName]) {
                const profile = this.config.profiles[this.profileName];
                const outputFile = profile.outputFile || this.profileName;
                this.outputPath = path.join(newRepoRoot, outputFile);
                this.log('   Output file path updated to: ' + this.outputPath);
            }
        } else {
            this.log('   No new .git repository found. Keeping current root.');
        }
    }
    
    shellQuote(str) {
        return "'" + String(str).replace(/'/g, "'\\\\''") + "'";
    }

    filterShellNoise(text) {
        if (!text) return text;
        const lines = String(text).split('\\n');
        const kept = lines.filter(line => {
            const l = line.trim();
            if (!l) return false;
            if (/cannot set terminal process group/i.test(l)) return false;
            if (/no job control in this shell/i.test(l)) return false;
            return true;
        });
        return kept.join('\\n').trim();
    }

    async runCommandWithFallback(command) {
        try {
            return await execAsync(command);
        } catch (error) {
            const msg = ((error && error.stderr) || '') + ((error && error.message) || '');
            if (!/not found|command not found/i.test(msg)) {
                throw error;
            }
            return await this.runCommandViaInteractiveShell(command);
        }
    }

    async runCommandViaInteractiveShell(command) {
        const shell = process.env.SHELL || '/bin/bash';
        const scriptFile = path.join(os.tmpdir(), 'clipwait-cmd-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.sh');
        await fs.writeFile(scriptFile, command, 'utf8');
        try {
            return await execAsync(this.shellQuote(shell) + ' -i ' + this.shellQuote(scriptFile));
        } finally {
            try { await fs.unlink(scriptFile); } catch (e) { /* ignore */ }
        }
    }

    async executeCommands(profile) {
        if (profile.defaultCleanTerminal) {
            await this.cleanTerminalProcesses();
        }
        if (!profile.commands || profile.commands.length === 0) {
            return true; // nothing to execute, considered finished
        }
        
        this.log('Executing ' + profile.commands.length + ' command(s)...');
        
        for (let i = 0; i < profile.commands.length; i++) {
            const command = profile.commands[i];
            this.log('[' + (i + 1) + '/' + profile.commands.length + '] Executing: ' + command);
            await this.updateMetadataActivity('command', command);
            
            try {
                const { stdout, stderr } = await this.runCommandWithFallback(command);
                const cleanStdout = (stdout || '').trim();
                const cleanStderr = this.filterShellNoise(stderr);
                if (cleanStdout) this.log('  Output: ' + cleanStdout);
                if (cleanStderr) this.log('  Stderr: ' + cleanStderr);
                this.log('  ✓ Command completed successfully');
            } catch (error) {
                const cleanMessage = this.filterShellNoise(error.message) || error.message;
                this.log('  ✗ Command failed: ' + cleanMessage);
                return false; // did not finish all commands
            }
        }
        return true; // all commands executed
    }
    
    async cleanTerminalProcesses() {
        if (!this.trackerTty || this.trackerTty === '?') {
            this.log('⚠ Clean Terminal: no TTY available');
            return;
        }
        const shellNames = ['bash', 'zsh', 'sh', 'fish', 'ksh', 'tcsh', 'dash'];
        const isShell = (comm) => shellNames.includes(String(comm).replace(/^-/, ''));

        const getProcs = () => {
            const res = [];
            try {
                const out = execSync('ps -t ' + this.trackerTty + ' -o pid=,pgid=,tpgid=,ppid=,comm= 2>/dev/null').toString();
                for (const line of out.split('\\n')) {
                    const parts = line.trim().split(' ').filter(Boolean);
                    if (parts.length < 5) continue;
                    const pid = parseInt(parts[0], 10);
                    const pgid = parseInt(parts[1], 10);
                    const tpgid = parseInt(parts[2], 10);
                    const ppid = parseInt(parts[3], 10);
                    const comm = parts.slice(4).join(' ');
                    if (!pid) continue;
                    res.push({ pid: pid, pgid: pgid, tpgid: tpgid, ppid: ppid, comm: comm });
                }
            } catch (e) { /* ignore */ }
            return res;
        };

        // Returns the foreground job's process group, or 0 when the terminal is
        // at the shell prompt (tpgid belongs to the shell / login tree).
        const foregroundJobGroup = (procs) => {
            let tpgid = 0;
            for (const p of procs) if (p.tpgid > 0) { tpgid = p.tpgid; break; }
            if (!tpgid) return 0;
            const member = procs.find(p => p.pgid === tpgid);
            if (member && isShell(member.comm)) return 0;
            return tpgid;
        };

        // Send a signal only to the children of a process group, never to the
        // shell/login session that owns the terminal.
        const signalChildren = (groupPid, sig) => {
            if (!groupPid || groupPid <= 1) return 0;
            let count = 0;
            try {
                const out = execSync('pgrep -P ' + groupPid + ' 2>/dev/null || true').toString();
                for (const line of out.split('\\n')) {
                    const pid = parseInt(line.trim(), 10);
                    if (!pid || pid <= 1) continue;
                    try { process.kill(pid, sig); count++; } catch (e) { /* ignore */ }
                }
            } catch (e) { /* ignore */ }
            return count;
        };

        let procs = getProcs();
        if (procs.length === 0) {
            this.log('🧹 Clean Terminal: no processes found on ' + this.trackerTty);
            return;
        }

        let fgGroup = foregroundJobGroup(procs);
        if (!fgGroup) {
            this.log('🧹 Clean Terminal: terminal is at the shell prompt, nothing to interrupt');
            return;
        }

        // 1) Gentle Ctrl+C: SIGINT to the foreground job group only.
        try { process.kill(-fgGroup, 'SIGINT'); this.log('🧹 Clean Terminal: sent SIGINT to foreground group ' + fgGroup); }
        catch (e) { /* ignore */ }

        await new Promise(resolve => setTimeout(resolve, 300));

        procs = getProcs();
        fgGroup = foregroundJobGroup(procs);
        if (!fgGroup) {
            this.log('🧹 Clean Terminal: foreground job ended after SIGINT');
            return;
        }

        // 2) SIGTERM to the foreground job group.
        try { process.kill(-fgGroup, 'SIGTERM'); this.log('🧹 Clean Terminal: sent SIGTERM to foreground group ' + fgGroup); }
        catch (e) { /* ignore */ }

        await new Promise(resolve => setTimeout(resolve, 300));

        procs = getProcs();
        fgGroup = foregroundJobGroup(procs);
        if (!fgGroup) {
            this.log('🧹 Clean Terminal: foreground job ended after SIGTERM');
            return;
        }

        // 3) Last resort: SIGKILL the children of the foreground job group,
        //    never the group's leader or any shell/login process.
        const killed = signalChildren(fgGroup, 'SIGKILL');
        if (killed > 0) {
            this.log('🧹 Clean Terminal: sent SIGKILL to ' + killed + ' child process(es) of group ' + fgGroup);
        } else {
            const leader = procs.find(p => p.pgid === fgGroup);
            if (leader && !isShell(leader.comm)) {
                try { process.kill(leader.pid, 'SIGKILL'); this.log('🧹 Clean Terminal: sent SIGKILL to job leader ' + leader.pid + ' (' + leader.comm + ')'); }
                catch (e) { /* ignore */ }
            } else {
                this.log('🧹 Clean Terminal: refusing to kill a shell/login process');
            }
        }
    }

    // Sends a key to a TTY input queue using TIOCSTI via python3. This is the
    // kernel-level equivalent of the user pressing a key, so the shell's own
    // readline, aliases and functions process it naturally. No pty bridge is
    // involved, so the terminal's line discipline is never altered.
    async injectKeyToTty(tty, ch) {
        const ttyPath = '/dev/' + tty;
        const py = [
            'import fcntl, termios, os, sys',
            'fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOCTTY)',
            'try:',
            '    fcntl.ioctl(fd, termios.TIOCSTI, sys.argv[2].encode())',
            'finally:',
            '    os.close(fd)'
        ].join('\\n');
        await execAsync('python3 -c ' + this.shellQuote(py) + ' ' + this.shellQuote(ttyPath) + ' ' + this.shellQuote(ch));
    }

    async executePostCommands() {
        if (!this.postCommands || this.postCommands.length === 0) return;
        const chain = this.postCommands.join(' && ');
        this.log('Executing ' + this.postCommands.length + ' post-flow command(s): ' + chain);

        if (!this.trackerTty || this.trackerTty === '?') {
            this.log('⚠ Post-flow: no TTY available to type the commands');
            return;
        }

        // Make sure the terminal is at a shell prompt before injecting anything.
        const promptReady = await this.waitForTerminalPrompt();
        if (!promptReady) {
            this.log('✗ Post-flow: terminal prompt not free, commands skipped');
            return;
        }

        // Inject the chain as if the user typed it, character by character, then
        // press Enter. The terminal's own shell runs it; readline interfaces
        // opened by the command lines work normally because they inherit the
        // real terminal directly.
        try {
            for (const ch of chain) {
                await this.injectKeyToTty(this.trackerTty, ch);
                await new Promise(resolve => setTimeout(resolve, 12));
            }
            await this.injectKeyToTty(this.trackerTty, '\\r');
            this.log('  ✓ Post-flow commands typed into the user terminal');
        } catch (error) {
            const cleanMessage = this.filterShellNoise(error.message) || error.message;
            this.log('  ✗ Post-flow: could not inject into terminal: ' + cleanMessage);
            this.log('  ⚠ Falling back to running the chain via the user shell (output sent to terminal)');
            const shell = process.env.SHELL || '/bin/bash';
            const scriptFile = path.join(
                os.tmpdir(),
                'clipwait-post-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.sh'
            );
            await fs.writeFile(scriptFile, chain + '\\n', 'utf8');
            try {
                await execAsync(this.shellQuote(shell) + ' -i ' + this.shellQuote(scriptFile));
            } catch (e) {
                this.log('  ✗ Post-flow fallback failed: ' + ((this.filterShellNoise(e.message) || e.message)));
            } finally {
                try { await fs.unlink(scriptFile); } catch (e) { /* ignore */ }
            }
        }
    }

    sendCompletionSignal() {
        // Send a bell character to the tracked terminal to notify user
        if (this.trackerTty) {
            try {
                const ttyDevice = '/dev/' + this.trackerTty;
                execSync('printf "\\a" > ' + ttyDevice);
                this.log('🔔 Notification signal sent to terminal ' + ttyDevice);
            } catch (error) {
                this.log('⚠ Could not send notification signal: ' + error.message);
            }
        } else {
            this.log('🔔 No terminal TTY to send notification signal.');
        }
        // Also log a clear message
        this.log('✅ All profile commands have been executed successfully.');
    }
    
    async checkClipboard() {
        if (this.isPaused) {
            return;
        }
        
        await this.checkDirectoryChange();
        
        const currentContent = await this.getClipboardContent();
        
        if (currentContent && currentContent !== this.lastClipboardContent) {
            this.lastClipboardContent = currentContent;
            this.log('New clipboard content detected');
            
            if (this.tagRestrictMode) {
                if (this.isStructGeneratorInstruction(currentContent)) {
                    this.log('✗ Tag Restrict Mode: Content rejected (struct generator instruction)');
                    return;
                }
                
                if (!this.hasCodeReplacerTags(currentContent)) {
                    this.log('✗ Tag Restrict Mode: Content rejected (no CODEREPLACER tags)');
                    return;
                }
                this.log('✓ Tag Restrict Mode: CODEREPLACER tags detected');
            }
            
            this.syncedContent = null;
            if (this.syncPathMode) {
                const syncedContent = await this.syncCodeReplacerPaths(currentContent);
                if (syncedContent === null) {
                    return;
                }
                this.syncedContent = syncedContent !== currentContent ? syncedContent : null;
            }

            if (!this.validateCodeReplacerPaths(this.syncedContent !== null ? this.syncedContent : currentContent)) {
                this.log('✗ Clipboard content rejected due to path validation failure');
                return;
            }
            
            const writeSuccess = await this.writeToFile(currentContent);
            
            if (writeSuccess && this.profileName) {
                const profile = this.config.profiles[this.profileName];
                if (profile) {
                    const allCommandsFinished = await this.executeCommands(profile);
                    if (this.postCommands && this.postCommands.length > 0) {
                        await this.executePostCommands();
                    }
                    if (this.notifyMode && allCommandsFinished) {
                        this.sendCompletionSignal();
                    }
                    if (this.pauseAfterMode && allCommandsFinished) {
                        if (this.pauseAfterAutoMode) {
                            this.log('✓ Auto mode: monitoring continues, waiting for the next clipboard change...');
                        } else {
                            this.isPaused = true;
                            this.log('⏸️  Auto-paused after commands finished');
                        }
                    }
                    if (this.nextDiffMode && allCommandsFinished) {
                        // Do NOT re-baseline to the current clipboard here.
                        // If the user copied the next content while the commands
                        // were still running, re-baselining would silently
                        // swallow it and force the user to copy twice.
                        const freshContent = await this.getClipboardContent();
                        if (freshContent === this.lastClipboardContent) {
                            this.log('✓ Next-Diff mode: waiting for clipboard content different from the last...');
                        } else {
                            this.log('✓ Next-Diff mode: new clipboard content already present, it will be processed on the next check...');
                        }
                    }
                }
            }
        }
    }
    
    // -s mode (Sync Paths): same logic as the interactive monitor, but the question
    // is asked directly in the tracked terminal (the answer is read from there).
    mapHeaderPaths(content, visit) {
        const startTag = '[' + 'CODEREPLACER-START' + ']';
        const pathTag = 'PA' + 'TH=' + "'";
        let out = '';
        let pos = 0;
        while (true) {
            const startIdx = content.indexOf(startTag, pos);
            if (startIdx === -1) break;
            let i = startIdx + startTag.length;
            while (i < content.length && content.charCodeAt(i) <= 32) i++;
            if (!content.startsWith(pathTag, i)) {
                out += content.slice(pos, i);
                pos = i;
                continue;
            }
            const valueStart = i + pathTag.length;
            const valueEnd = content.indexOf("'", valueStart);
            if (valueEnd === -1) break;
            const rawPath = content.slice(valueStart, valueEnd);
            const replaced = visit(rawPath);
            out += content.slice(pos, valueStart) + (typeof replaced === 'string' ? replaced : rawPath);
            pos = valueEnd;
        }
        return out + content.slice(pos);
    }

    async findSimilarPathMap(content) {
        const result = { outside: [], oldRoot: null, pairs: [], unresolved: [] };
        const entries = [];
        this.mapHeaderPaths(content, (rawPath) => {
            if (result.outside.includes(rawPath)) return null;
            const resolved = path.resolve(rawPath);
            const relative = path.relative(this.currentRoot, resolved);
            if (relative.startsWith('..') || path.isAbsolute(relative)) {
                result.outside.push(rawPath);
                entries.push({
                    rawPath: rawPath,
                    resolved: resolved,
                    segs: resolved.split(path.sep).filter(Boolean),
                    exact: null,
                    exactRoot: null
                });
            }
            return null;
        });
        if (entries.length === 0) return result;

        const exists = async (target) => {
            try {
                await fs.stat(target);
                return true;
            } catch (error) {
                return false;
            }
        };

        const votes = new Map();
        for (const entry of entries) {
            for (let k = 0; k < entry.segs.length; k++) {
                const target = path.join(this.currentRoot, ...entry.segs.slice(k));
                if (await exists(target)) {
                    entry.exact = target;
                    entry.exactRoot = path.sep + entry.segs.slice(0, k).join(path.sep);
                    votes.set(entry.exactRoot, (votes.get(entry.exactRoot) || 0) + 1);
                    break;
                }
            }
        }

        let bestVotes = 0;
        for (const [root, count] of votes) {
            if (count > bestVotes) {
                bestVotes = count;
                result.oldRoot = root;
            }
        }

        for (const entry of entries) {
            let target = null;
            if (result.oldRoot) {
                const rel = path.relative(result.oldRoot, entry.resolved);
                if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                    target = path.join(this.currentRoot, rel);
                }
            }
            if (!target && entry.exact) {
                target = entry.exact;
            }
            if (!target) {
                for (let k = 0; k <= entry.segs.length - 2; k++) {
                    const candidate = path.join(this.currentRoot, ...entry.segs.slice(k));
                    if (await exists(path.dirname(candidate))) {
                        target = candidate;
                        break;
                    }
                }
            }
            if (target && !target.includes("'")) {
                result.pairs.push({ from: entry.rawPath, to: target });
            } else {
                result.unresolved.push(entry.rawPath);
            }
        }
        return result;
    }

    rewriteCodeReplacerPaths(content, mapping) {
        return this.mapHeaderPaths(content, (rawPath) => (mapping.has(rawPath) ? mapping.get(rawPath) : null));
    }

    async shellExists(pid) {
        if (!pid) return false;
        try {
            await fs.access('/proc/' + pid);
            return true;
        } catch (error) {
            return false;
        }
    }

    // Finds the shell that is in the foreground of the tracked terminal straight from
    // the terminal itself (ps lists the processes of that tty with their group, their
    // session and the foreground group of the tty). A shell that is the foreground group
    // is waiting at its prompt. Returns { pid, pgid, cwd } or null.
    getTerminalForegroundShell() {
        if (!this.trackerTty || this.trackerTty === '?') return null;
        const shellNames = ['bash', 'zsh', 'sh', 'fish', 'ksh', 'tcsh', 'dash'];
        let out = '';
        try {
            out = execSync('ps -t ' + this.trackerTty + ' -o pid=,pgid=,tpgid=,sess=,comm= 2>/dev/null').toString();
        } catch (error) {
            return null;
        }
        let fallback = null;
        for (const line of out.split('\\n')) {
            const parts = line.trim().split(' ').filter(Boolean);
            if (parts.length < 5) continue;
            const pid = parseInt(parts[0], 10);
            const pgid = parseInt(parts[1], 10);
            const tpgid = parseInt(parts[2], 10);
            const sess = parseInt(parts[3], 10);
            const comm = parts.slice(4).join(' ').replace(/^-/, '');
            if (!(pid === pgid && pgid === tpgid && shellNames.includes(comm))) continue;
            const cwd = this.getShellCwd(pid);
            if (!cwd) continue;
            const found = { pid: pid, pgid: pgid, cwd: cwd };
            if (pid === sess) return found;
            if (!fallback) fallback = found;
        }
        return fallback;
    }

    // Waits (up to 5 minutes) until the terminal has a shell waiting at its prompt.
    async waitForTerminalPrompt() {
        const deadline = Date.now() + 5 * 60 * 1000;
        let waitLogged = false;
        while (this.isMonitoring && Date.now() < deadline) {
            const fg = this.getTerminalForegroundShell();
            if (fg) return fg;
            if (!waitLogged) {
                this.log('⏳ Waiting for the terminal prompt to be free to ask the question...');
                waitLogged = true;
            }
            await new Promise(resolve => setTimeout(resolve, 300));
        }
        this.log('✗ Terminal prompt was not free in time, question skipped');
        return null;
    }

    // Aligns the base directory used by -s mode with the REAL directory of the shell
    // that is in the foreground of the terminal (its nearest .git root, or the
    // directory itself when there is none). It only changes this background process
    // (its own directory), never the shell.
    async applySyncRoot(cwd) {
        if (!this.syncPathMode || !cwd) return;

        let root = cwd;
        let dir = cwd;
        while (dir !== path.dirname(dir)) {
            try {
                const stats = await fs.stat(path.join(dir, '.git'));
                if (stats.isDirectory()) {
                    root = dir;
                    break;
                }
            } catch (e) { /* .git not found, continue upward */ }
            dir = path.dirname(dir);
        }

        this.lastTrackedDir = cwd;
        if (root !== this.currentRoot) {
            this.log('📁 Sync Paths: base directory set to the terminal directory: ' + root);
            this.currentRoot = root;
            try { process.chdir(root); } catch (e) { /* ignore */ }
            if (this.profileName && this.config.profiles && this.config.profiles[this.profileName]) {
                const profile = this.config.profiles[this.profileName];
                this.outputPath = path.join(root, profile.outputFile || this.profileName);
            }
        }
    }

    // Opens the tracked terminal device without making it the controlling terminal.
    async openTerminal() {
        if (!this.trackerTty || this.trackerTty === '?') {
            this.log('⚠ No terminal TTY available to ask the question');
            return null;
        }
        const c = fs.constants || {};
        const flags = (c.O_RDWR || 2) | (c.O_NOCTTY || 256);
        try {
            return await fs.open('/dev/' + this.trackerTty, flags);
        } catch (error) {
            this.log('⚠ Could not open terminal: ' + error.message);
            return null;
        }
    }

    async writeToTerminal(text) {
        const fh = await this.openTerminal();
        if (!fh) return false;
        try {
            await fh.write(text);
            return true;
        } catch (error) {
            this.log('⚠ Could not write to terminal: ' + error.message);
            return false;
        } finally {
            try { await fh.close(); } catch (e) { /* ignore */ }
        }
    }

    // Asks a y/n question directly in the tracked terminal. The question is drawn on the
    // terminal alternate screen, so the normal screen (prompt, cursor, current path) is
    // left exactly as it was. The foreground process group of the terminal (the shell at
    // its prompt, found by getTerminalForegroundShell) is paused while the question is
    // open so the shell does not receive the answer, then it is resumed.
    // Returns 'y', 'n' or null (no answer / not possible).
    async askOnTerminal(text, fgPgid) {
        const deadline = Date.now() + 5 * 60 * 1000;
        if (!this.trackerTty || this.trackerTty === '?') {
            this.log('⚠ No terminal TTY available to ask the question');
            return null;
        }
        if (!fgPgid || fgPgid <= 1) {
            this.log('✗ No shell found in the terminal, question skipped');
            return null;
        }
        const ttyPath = '/dev/' + this.trackerTty;

        let answer = null;
        let fh = null;
        let savedStty = null;
        let altScreen = false;
        try {
            fh = await this.openTerminal();
            if (!fh) return null;
            savedStty = execSync('stty -F ' + ttyPath + ' -g').toString().trim();
            process.kill(-fgPgid, 'SIGSTOP');
            this.stoppedShellPid = -fgPgid;
            execSync('stty -F ' + ttyPath + ' -icanon -echo min 0 time 2');
            altScreen = true;
            await fh.write('\\x1b[?1049h\\x1b[2J\\x1b[H' + text);

            const buf = Buffer.alloc(32);
            while (this.isMonitoring && Date.now() < deadline) {
                const res = await fh.read(buf, 0, buf.length, null);
                if (!res.bytesRead) continue;
                const typed = buf.toString('utf8', 0, res.bytesRead).toLowerCase();
                let found = null;
                for (const ch of typed) {
                    if (ch === 'y' || ch === 'n' || ch === '\\u0003') {
                        found = ch === 'y' ? 'y' : 'n';
                        break;
                    }
                }
                if (found) {
                    answer = found;
                    await fh.write(found + '\\r\\n');
                    break;
                }
            }
        } catch (error) {
            this.log('⚠ Could not ask the question in the terminal: ' + error.message);
        } finally {
            if (altScreen && fh) {
                try { await fh.write('\\x1b[?1049l'); } catch (e) { /* ignore */ }
            }
            if (savedStty) {
                try { execSync('stty -F ' + ttyPath + ' ' + savedStty); } catch (e) { /* ignore */ }
            }
            if (this.stoppedShellPid) {
                try { process.kill(this.stoppedShellPid, 'SIGCONT'); } catch (e) { /* ignore */ }
                this.stoppedShellPid = null;
            }
            if (fh) {
                try { await fh.close(); } catch (e) { /* ignore */ }
            }
        }
        return answer;
    }

    // Asks the y/n question in a desktop dialog (zenity / kdialog), without touching the
    // terminal, the shell or any signal. Returns 'y', 'n', null (timeout) or undefined when
    // no dialog tool or display is available (the caller then uses the terminal question).
    async askWithDialog(text) {
        const q = (s) => this.shellQuote(s);
        const safe = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;');
        const candidates = [
            ['zenity', 'zenity --question --title ' + q('ClipWait -s') + ' --width 640 --ok-label Yes --cancel-label No --text ' + q(safe)],
            ['kdialog', 'kdialog --title ' + q('ClipWait -s') + ' --yesno ' + q(String(text))]
        ];
        for (const [name, cmd] of candidates) {
            try {
                execSync('command -v ' + name + ' >/dev/null 2>&1', { shell: '/bin/sh' });
            } catch (e) {
                continue;
            }
            try {
                await execAsync(cmd, { timeout: 5 * 60 * 1000 });
                return 'y';
            } catch (error) {
                const err = ((error && error.stderr) || '') + ((error && error.message) || '');
                if (error && error.killed) return null;
                if (/display|Unable to init|Unknown option|unrecognized|Usage/i.test(err)) continue;
                if (error && error.code === 1) return 'n';
                continue;
            }
        }
        return undefined;
    }

    async syncCodeReplacerPaths(content) {
        let fg = this.getTerminalForegroundShell();
        if (fg) await this.applySyncRoot(fg.cwd);
        let info = await this.findSimilarPathMap(content);
        if (info.outside.length === 0) {
            return content;
        }

        if (!fg) {
            fg = await this.waitForTerminalPrompt();
            if (!fg) return null;
            await this.applySyncRoot(fg.cwd);
            info = await this.findSimilarPathMap(content);
            if (info.outside.length === 0) {
                return content;
            }
        }

        const lines = [];
        lines.push('\\x07🧭 ClipWait -s: the clipboard paths differ from the current directory.');
        lines.push('   Current directory: ' + this.currentRoot);
        if (info.oldRoot) {
            lines.push('   Previous base:     ' + info.oldRoot);
        }
        info.pairs.forEach(p => lines.push('   ' + p.from + '  ->  ' + p.to));
        info.unresolved.forEach(p => lines.push('   ' + p + '  ->  (no similar path found here)'));

        this.log('🧭 Sync Paths: clipboard paths differ from ' + this.currentRoot);
        info.pairs.forEach(p => this.log('   ' + p.from + ' -> ' + p.to));
        info.unresolved.forEach(p => this.log('   ' + p + ' -> (no similar path found here)'));

        if (info.unresolved.length > 0) {
            await this.writeToTerminal('\\x07');
            this.log('✗ Sync Paths: no similar path found for every path, content skipped');
            return null;
        }

        const dialogBody = lines.map(l => l.replace('\\x07', '')).join('\\n');
        this.log('❓ Asking in a dialog (terminal untouched)...');
        let answer = await this.askWithDialog(dialogBody + '\\n\\nApply the changes here, fixing the paths to the current directory?');
        if (answer === undefined) {
            lines.push('Apply the changes here, fixing the paths to the current directory? (y/n): ');
            this.log('❓ No dialog available, asking in the terminal...');
            answer = await this.askOnTerminal(lines.join('\\r\\n'), fg.pgid);
        }

        if (answer !== 'y') {
            this.log(answer === null ? '✗ Sync Paths: no answer received, content skipped' : '✗ Sync Paths: answered no, content skipped');
            return null;
        }

        this.log('✓ Sync Paths: answered yes, paths fixed to the current directory');
        return this.rewriteCodeReplacerPaths(content, new Map(info.pairs.map(p => [p.from, p.to])));
    }

    async start() {
        this.log('🚀 Background Clipboard Monitor Started');
        if (this.syncPathMode) {
            const startFg = this.getTerminalForegroundShell();
            if (startFg) await this.applySyncRoot(startFg.cwd);
        }
        this.log('   Current root: ' + this.currentRoot);
        if (this.syncPathMode) {
            this.log('   Sync Paths mode (-s) enabled');
        }
        if (this.trackerShellPid) {
            this.log('   Initial shell PID: ' + this.trackerShellPid);
            if (this.trackerSessionId) {
                this.log('   Session ID: ' + this.trackerSessionId);
            }
        }
        
        await this.loadConfig();
        
        if (this.profileName && this.config.profiles[this.profileName]) {
            const profile = this.config.profiles[this.profileName];
            const outputFile = profile.outputFile || this.profileName;
            this.outputPath = path.join(this.currentRoot, outputFile);
            this.log('   Output file: ' + this.outputPath);
        } else {
            this.log('✗ No profile specified or profile not found');
            return;
        }
        
        // Skip initial clipboard content - only process changes after monitoring starts
        this.lastClipboardContent = await this.getClipboardContent();
        this.log('ℹ️  Current clipboard content will be ignored - waiting for new changes...');
        
        while (this.isMonitoring) {
            await this.checkClipboard();
            await new Promise(resolve => setTimeout(resolve, this.config.interval));
        }
    }
}

const monitor = new BackgroundClipboardMonitor();

process.on('SIGINT', () => {
    monitor.isMonitoring = false;
    monitor.log('👋 Background monitor stopped');
    process.exit(0);
});

process.on('SIGTERM', () => {
    monitor.isMonitoring = false;
    monitor.log('👋 Background monitor stopped');
    process.exit(0);
});

monitor.start().catch(error => {
    monitor.log('✗ Fatal error: ' + error.message);
    process.exit(1);
});
`;
    }

    async loadBgMetadata() {
        const metadataPath = path.join(this.configDir, 'bg-processes.json');
        try {
            const data = await fs.readFile(metadataPath, 'utf8');
            return JSON.parse(data);
        } catch (error) {
            if (error.code === 'ENOENT') {
                return { processes: [] };
            }
            console.error('Error loading bg metadata:', error);
            return { processes: [] };
        }
    }

    async saveBgMetadata(data) {
        const metadataPath = path.join(this.configDir, 'bg-processes.json');
        await fs.mkdir(path.dirname(metadataPath), { recursive: true });
        await fs.writeFile(metadataPath, JSON.stringify(data, null, 2), 'utf8');
    }

    formatIdleTime(seconds) {
        if (seconds < 60) return `${seconds}s`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
        return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    }

    async manageBackgroundProcesses() {
        console.log('\n' + '='.repeat(70));
        console.log('ClipWait Background Processes');
        console.log('='.repeat(70));

        let metadata = await this.loadBgMetadata();
        let processes = metadata.processes || [];
        const syPMList = SyPM.list();

        // Auto-cleanup dead processes
        const aliveProcesses = processes.filter(bgProc => {
            const syProc = syPMList.find(p => p.id === bgProc.sypmId);
            return syProc && (syProc.status === 'Running' || syProc.status === 'Restarting');
        });
        if (aliveProcesses.length !== processes.length) {
            const removedCount = processes.length - aliveProcesses.length;
            metadata.processes = aliveProcesses;
            await this.saveBgMetadata(metadata);
            processes = aliveProcesses;
            console.log(`🧹 Auto-cleaned ${removedCount} dead process(es).`);
        }

        if (processes.length === 0) {
            console.log('No ClipWait background processes running.');
            console.log('Start one with: node clipwait.js --bg <profile>');
            return;
        }

        // Capture current session for highlighting
        const info = this.captureTerminalInfo();
        const currentSessionId = info.sessionId;

        // Display compact list
        for (let i = 0; i < processes.length; i++) {
            const bgProc = processes[i];
            const syProc = syPMList.find(p => p.id === bgProc.sypmId);
            const isAlive = syProc && (syProc.status === 'Running' || syProc.status === 'Restarting');
            const statusSymbol = isAlive ? '🟢' : '🔴';
            const pid = syProc ? syProc.pid : 'N/A';
            const idleSeconds = bgProc.lastActivityAt ? Math.floor((Date.now() - new Date(bgProc.lastActivityAt).getTime()) / 1000) : null;
            const idleStr = idleSeconds === null ? 'N/A' : this.formatIdleTime(idleSeconds);
            const isCurrentSession = currentSessionId && bgProc.sessionId === currentSessionId;
            const sessionMarker = isCurrentSession ? ' *' : '';

            let line = `${i+1}. [${statusSymbol}] ${bgProc.name} PID:${pid} idle:${idleStr}${sessionMarker}`;
            if (isCurrentSession) {
                line = `\x1b[1;32m${line}\x1b[0m`; // bold green
            } else if (!isAlive) {
                line = `\x1b[31m${line}\x1b[0m`; // red
            }
            console.log(line);
        }
        if (currentSessionId) {
            console.log('* = process from current terminal session');
        }

        console.log('\nOptions:');
        console.log('  l <num>  Show live logs');
        console.log('  d <num>  Show details');
        console.log('  r <num>  Remove (kill)');
        console.log('  q        Quit manager');

        while (true) {
            const input = await this.question('\nAction: ');
            const parts = input.trim().split(/\s+/);
            if (parts.length === 0) continue;
            const cmd = parts[0].toLowerCase();

            if (cmd === 'q') break;

            if ((cmd === 'r' || cmd === 'l' || cmd === 'd') && parts.length >= 2) {
                const idx = parseInt(parts[1]) - 1;
                if (idx >= 0 && idx < processes.length) {
                    const bgProc = processes[idx];
                    if (cmd === 'r') {
                        console.log(`Removing process: ${bgProc.name} (${bgProc.sypmId})`);
                        const killed = SyPM.kill(bgProc.sypmId);
                        if (killed) {
                            metadata.processes = metadata.processes.filter(p => p.bgToken !== bgProc.bgToken);
                            await this.saveBgMetadata(metadata);
                            console.log('✓ Process removed from manager.');
                        } else {
                            console.log('⚠ Could not kill process.');
                        }
                        // Refresh and return to show updated list
                        return this.manageBackgroundProcesses();
                    } else if (cmd === 'l') {
                        console.log(`Following logs for ${bgProc.name}...`);
                        SyPM.log(bgProc.sypmId);
                        console.log('Log following ended.');
                    } else if (cmd === 'd') {
                        this.showBgProcessDetails(bgProc, syPMList.find(p => p.id === bgProc.sypmId));
                    }
                } else {
                    console.log('Invalid process number.');
                }
            } else {
                console.log('Invalid command.');
            }
        }
    }

    showBgProcessDetails(bgProc, syProc) {
        const isAlive = syProc && (syProc.status === 'Running' || syProc.status === 'Restarting');
        const status = isAlive ? '🟢 Running' : '🔴 Dead';
        const idleSeconds = bgProc.lastActivityAt ? Math.floor((Date.now() - new Date(bgProc.lastActivityAt).getTime()) / 1000) : null;
        const idleStr = idleSeconds === null ? 'N/A' : this.formatIdleTime(idleSeconds);
        console.log(`\nDetails for ${bgProc.name}:`);
        console.log(`  Status: ${status}`);
        console.log(`  SyPM ID: ${bgProc.sypmId} | PID: ${syProc ? syProc.pid : 'N/A'}`);
        console.log(`  Profile: ${bgProc.profile}`);
        console.log(`  Terminal: tty=${bgProc.tty || '?'}, shellPID=${bgProc.shellPid}, session=${bgProc.sessionId || '?'}`);
        console.log(`  Started: ${new Date(bgProc.startedAt).toLocaleString()}`);
        console.log(`  Last Activity: ${bgProc.lastActivityAt ? new Date(bgProc.lastActivityAt).toLocaleString() + ' (' + idleStr + ' idle)' : 'Never'}`);
        console.log(`  Last 3 Paths:`);
        if (bgProc.lastTrackedDirs && bgProc.lastTrackedDirs.length > 0) {
            bgProc.lastTrackedDirs.forEach(dir => console.log(`    - ${dir}`));
        } else {
            console.log(`    (none)`);
        }
        console.log(`  Last 5 Commands:`);
        if (bgProc.executedCommands && bgProc.executedCommands.length > 0) {
            bgProc.executedCommands.forEach(cmd => console.log(`    - ${cmd}`));
        } else {
            console.log(`    (none)`);
        }
        if (syProc && syProc.log) {
            console.log(`  Log: ${syProc.log}`);
        }
    }

    async showStatusForCurrentSession() {
        console.log('🔍 Checking ClipWait background process for current terminal session...');
        const info = this.captureTerminalInfo();
        if (!info.sessionId) {
            console.log('✗ Could not determine terminal session ID.');
            return;
        }
        const metadata = await this.loadBgMetadata();
        const processes = (metadata.processes || []).filter(p => p.sessionId === info.sessionId);
        if (processes.length === 0) {
            console.log('No ClipWait background process found for this session.');
            return;
        }
        // Filter alive
        const syPMList = SyPM.list();
        const alive = processes.filter(p => {
            const syProc = syPMList.find(sp => sp.id === p.sypmId);
            return syProc && (syProc.status === 'Running' || syProc.status === 'Restarting');
        });
        if (alive.length === 0) {
            console.log('No alive ClipWait background process for this session.');
            return;
        }
        // Sort by startedAt descending, pick first
        alive.sort((a,b) => new Date(b.startedAt) - new Date(a.startedAt));
        const target = alive[0];
        console.log(`Following logs for ClipWait background process: ${target.name} (ID: ${target.sypmId})`);
        console.log('Press Ctrl+C to stop following logs...\n');
        
        // Use tail -f to continuously follow the log file
        const logPath = path.join(os.homedir(), '.clipboard-monitor', 'clipwait-bg-' + target.bgToken + '.log');
        const tailProcess = exec('tail -f "' + logPath + '"');
        
        tailProcess.stdout.on('data', (data) => {
            process.stdout.write(data);
        });
        
        tailProcess.stderr.on('data', (data) => {
            process.stderr.write(data);
        });
        
        // Wait for user to press Ctrl+C
        await new Promise((resolve) => {
            const handleSignal = () => {
                tailProcess.kill();
                process.removeListener('SIGINT', handleSignal);
                process.removeListener('SIGTERM', handleSignal);
                resolve();
            };
            process.on('SIGINT', handleSignal);
            process.on('SIGTERM', handleSignal);
        });
    }

    async startBackgroundMode(profileName, notifyMode = false, pauseAfterMode = false, pauseAfterAutoMode = false) {
        console.log('🚀 Starting ClipWait in background mode with terminal tracking...');
        
        // Capture terminal info before backgrounding
        const info = this.captureTerminalInfo();
        if (!info.shellPid) {
            console.error('✗ Could not find shell PID. Cannot track terminal directory.');
            return false;
        }
        
        this.trackerShellPid = info.shellPid;
        this.trackerTty = info.tty;
        this.trackerSessionId = info.sessionId; // NEW
        
        console.log(`✓ Shell PID: ${info.shellPid}`);
        console.log(`✓ TTY: ${info.tty || 'unknown'}`);
        console.log(`✓ Session ID: ${info.sessionId || 'unknown'}`);
        console.log(`✓ Current directory: ${this.currentRoot}`);
        if (notifyMode) {
            console.log('🔔 Notification mode enabled: will send terminal signal when commands finish.');
        }
        if (pauseAfterMode) {
            if (pauseAfterAutoMode) {
                console.log('⏸️  Auto-wait-after-commands mode enabled (no manual resume needed).');
            } else {
                console.log('⏸️  Auto-pause-after-commands mode enabled.');
            }
        }
        if (this.nextDiffMode) {
            console.log('🔁 Next-Diff mode enabled: after commands finish, only clipboard content different from the last will be processed.');
        }
        
        if (this.syncPathMode) {
            console.log('🧭 Sync Paths mode enabled (-s): header paths that differ from the current directory will be fixed after asking.');
            console.log('   The question will appear directly in this terminal (answer y/n) every time a similar path is detected.');
        }

        // Generate unique token for this background process
        const bgToken = `bg_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
        const processName = `clipwait-bg-${bgToken}`;
        
        // Create background script
        const bgScript = this.createBackgroundScript(
            profileName || this.config.activeProfile,
            this.tagRestrictMode,
            info.shellPid,
            info.tty,
            info.sessionId,
            bgToken,
            notifyMode,
            pauseAfterMode,
            pauseAfterAutoMode,
            this.nextDiffMode,
            this.postCommands
        );
        
        // Write background script to temp file
        const bgFile = path.join(this.configDir, `clipwait-bg-${bgToken}.mjs`);
        await fs.writeFile(bgFile, bgScript, 'utf8');
        
        console.log('📝 Created background script: ' + bgFile);
        console.log('🚀 Starting background process with SyPM...');
        
        try {
            const processInfo = SyPM.run(bgFile, {
                name: processName,
                autoRestart: true,
                restartTries: 10,
                uniqueNameLock: true
            });
            
            // Save metadata
            const metadata = await this.loadBgMetadata();
            metadata.processes = metadata.processes || [];
            metadata.processes.push({
                bgToken: bgToken,
                sypmId: processInfo.id,
                name: processName,
                profile: profileName,
                shellPid: info.shellPid,
                tty: info.tty,
                sessionId: info.sessionId,
                startedAt: new Date().toISOString(),
                lastActivityAt: new Date().toISOString(),
                lastTrackedDirs: [this.currentRoot],
                executedCommands: [],
                currentRoot: this.currentRoot
            });
            await this.saveBgMetadata(metadata);
            
            console.log('✅ ClipWait background process started successfully!');
            console.log('📋 Process Info:');
            console.log('  - Name: ' + processInfo.name);
            console.log('  - PID: ' + processInfo.pid);
            console.log('  - ID: ' + processInfo.id);
            console.log('  - Log: ' + processInfo.log);
            
            console.log('\n📝 To manage background processes:');
            console.log('  node clipwait.js --bg');
            
            console.log('\n📝 To view logs:');
            console.log('  node SyPM.js --log ' + processInfo.id);
            console.log('  or');
            console.log('  tail -f ' + path.join(os.tmpdir(), 'clipwait-bg-' + bgToken + '.log'));
            
            console.log('\n🔍 To stop ClipWait:');
            console.log('  node SyPM.js --kill ' + processInfo.id);
            console.log('  or');
            console.log('  node SyPM.js --kill ' + processName);
            
            return true;
        } catch (error) {
            console.error('❌ Error starting background process:', error);
            return false;
        }
    }

    async mainMenu() {
        await this.loadOrCreateConfig();
        
        const args = process.argv.slice(2);
        let tagMode = false;
        let bgModeRequested = false;
        let statusMode = false;
        let notifyMode = false;
        let pauseAfterMode = false;
        let pauseAfterAutoMode = false;
        let nextDiffMode = false;
        let syncPathMode = false;
        let argProfile = null;
        
        // Parse arguments in any order, track explicit flags
        const remainingArgs = [];
        let explicitBg = false;
        let explicitTag = false;
        let explicitNotify = false;
        let explicitPauseAfter = false;
        let explicitPauseAfterAuto = false;
        let explicitPauseChosen = false;
        let explicitNextDiff = false;
        for (const arg of args) {
            if (arg === '--tag') {
                tagMode = true;
                explicitTag = true;
            } else if (arg === '--bg') {
                bgModeRequested = true;
                explicitBg = true;
            } else if (arg === '--status') {
                statusMode = true;
            } else if (arg === '--notify') {
                notifyMode = true;
                explicitNotify = true;
            } else if (arg === '--pause-after') {
                pauseAfterMode = true;
                explicitPauseAfter = true;
                explicitPauseChosen = true;
            } else if (arg === '--pause-after-auto') {
                pauseAfterMode = true;
                pauseAfterAutoMode = true;
                explicitPauseAfterAuto = true;
                explicitPauseChosen = true;
            } else if (arg === '-s' || arg === '--s') {
                syncPathMode = true;
            } else if (arg === '--next-diff') {
                nextDiffMode = true;
                explicitNextDiff = true;
            } else {
                remainingArgs.push(arg);
            }
        }
        
        if (statusMode) {
            await this.showStatusForCurrentSession();
            this.rl.close();
            return;
        }
        
        if (remainingArgs.length > 0) {
            argProfile = remainingArgs[0];
            this.postCommands = remainingArgs.slice(1);
            // Apply profile default flags if not explicitly set
            const profile = this.config.profiles[argProfile];
            if (profile) {
                if (!explicitBg && profile.defaultBg) bgModeRequested = true;
                if (!explicitTag && profile.defaultTag) tagMode = true;
                if (!explicitNotify && profile.defaultNotify) notifyMode = true;
                if (!explicitPauseChosen) {
                    if (profile.defaultPauseAfterAuto) {
                        pauseAfterMode = true;
                        pauseAfterAutoMode = true;
                    } else if (profile.defaultPauseAfter) {
                        pauseAfterMode = true;
                    }
                }
                if (!explicitNextDiff && profile.defaultNextDiff) nextDiffMode = true;
            }
        }
        
        if (tagMode) {
            this.tagRestrictMode = true;
            console.log('🔒 Tag Restrict Mode enabled: Only content with CODEREPLACER tags will be processed.');
            console.log('   Struct generator instructions will be automatically filtered out.');
        }
        
        if (bgModeRequested) {
            this.bgMode = true;
            console.log('🔍 Background Mode enabled.');
        }

        if (pauseAfterMode) {
            this.pauseAfterMode = true;
            if (pauseAfterAutoMode) {
                this.pauseAfterAutoMode = true;
                console.log('⏸️  Auto-Wait After Commands mode enabled: monitoring will continue automatically after commands finish (no need to press P).');
            } else {
                console.log('⏸️  Auto-Pause After Commands mode enabled: monitoring will pause after all commands finish.');
            }
        }

        if (nextDiffMode) {
            this.nextDiffMode = true;
            console.log('🔁 Next-Diff mode enabled: after commands finish, only clipboard content different from the last will be processed.');
        }
        
        if (syncPathMode) {
            this.syncPathMode = true;
            console.log('🧭 Sync Paths mode enabled (-s): header paths that differ from the current directory will be fixed after asking.');
        }

        // If background mode is enabled and no profile specified, open manager
        if (this.bgMode && !argProfile) {
            await this.manageBackgroundProcesses();
            this.rl.close();
            return;
        }
        
        // If background mode is enabled with a profile, start background process and exit
        if (this.bgMode) {
            if (argProfile && !this.config.profiles[argProfile]) {
                console.error(`✗ Profile "${argProfile}" not found.`);
                return;
            }
            
            await this.startBackgroundMode(argProfile, notifyMode, pauseAfterMode, pauseAfterAutoMode);
            this.rl.close();
            return;
        }
        
        // Regular mode
        if (argProfile && this.config.profiles[argProfile]) {
            await this.startMonitoring(argProfile);
            return;
        }
        
        while (true) {
            console.log('\n' + '='.repeat(60));
            console.log('Clipboard Monitor - Main Menu');
            if (this.tagRestrictMode) {
                console.log('🔒 TAG RESTRICT MODE ACTIVE');
                console.log('   (Struct generator instructions filtered)');
            }
            console.log('='.repeat(60));
            console.log('1. Start monitoring');
            console.log('2. Manage profiles');
            console.log('3. Show profiles');
            console.log('4. Exit');
            
            const choice = await this.question('\nSelect option: ');
            
            switch (choice) {
                case '1':
                    await this.showProfiles();
                    const profileName = await this.question('\nEnter profile name to start: ');
                    if (this.config.profiles[profileName]) {
                        await this.startMonitoring(profileName);
                    } else {
                        console.log('Profile not found.');
                    }
                    break;
                case '2':
                    await this.manageProfiles();
                    break;
                case '3':
                    await this.showProfiles();
                    break;
                case '4':
                    console.log('Goodbye!');
                    this.rl.close();
                    process.exit(0);
                default:
                    console.log('Invalid option.');
            }
        }
    }
}

const monitor = new ClipboardMonitor();

process.on('SIGINT', () => {
    console.log('\nReceived SIGINT. Stopping...');
    monitor.isMonitoring = false;
    monitor.rl.close();
    process.exit(0);
});

process.on('SIGTERM', () => {
    console.log('Received SIGTERM. Stopping...');
    monitor.isMonitoring = false;
    monitor.rl.close();
    process.exit(0);
});

process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
    monitor.isMonitoring = false;
    monitor.rl.close();
    process.exit(1);
});

// Only set up interactive key handling if not in background mode
if (!process.argv.includes('--bg')) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', (key) => {
        if (key === 'p' || key === 'P') {
            if (monitor.isMonitoring) {
                monitor.togglePause();
            }
        }
        if (key === '\u0003') {
            console.log('\nReceived Ctrl+C. Stopping...');
            monitor.isMonitoring = false;
            monitor.rl.close();
            process.exit(0);
        }
    });
}

monitor.mainMenu().catch(error => {
    console.error('Failed to start:', error);
    process.exit(1);
});
