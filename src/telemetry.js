const fs = require('fs');
const path = require('path');
const os = require('os');

const PASSIVE_TIMER_REGEX = /^(?:Timer|Cron|Schedule)\s*:/i;
const TASK_START_ID_REGEX = /^Tool is running as a background task with task id:\s*([^\s\r\n]+)/im;
const TASK_DESCRIPTION_REGEX = /^Task Description:\s*([^\r\n]+)/im;
const TASK_LOG_PATH_REGEX = /^Task logs are available at:\s*[^\r\n]*[/\\]([^/\r\n]+\.log)/im;
const TASK_FINISHED_REGEX = /Task id\s+["']?([^\s"']+)["']?\s+(?:was\s+)?(finished|completed|failed|cancelled|canceled|killed|exited|stopped)\b/gi;
const TASK_CANCELED_OUTCOME_REGEX = /^(?:cancelled|canceled|killed)$/i;
const FORCE_STOP_NOTICE_REGEX = /\[Notice\]\s*All your subagents and background tasks have been stopped\b/i;
const MANAGE_TASK_TERMINAL_REGEX = /^Task:\s*([^\s\r\n]+)\r?\nStatus:\s*(DONE|COMPLETED|FINISHED|KILLED|CANCELL?ED|FAILED|ERROR)\b/gim;

/**
 * Parses an ISO timestamp string into epoch milliseconds, returning null if invalid.
 * @param {string} value
 * @returns {number|null}
 */
function parseTimestampMs(value) {
    if (typeof value !== 'string' || !value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Reads the last non-empty line of a file efficiently without loading the full file.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string}
 */
function getLastLine(filePath, maxBytes = 8192) {
    try {
        const stat = fs.statSync(filePath);
        if (stat.size === 0) return '';
        const bufferSize = Math.min(maxBytes, stat.size);
        const startOffset = stat.size - bufferSize;
        const buffer = Buffer.alloc(bufferSize);
        const fd = fs.openSync(filePath, 'r');
        try {
            fs.readSync(fd, buffer, 0, bufferSize, startOffset);
        } finally {
            fs.closeSync(fd);
        }
        let text = buffer.toString('utf8');
        if (startOffset > 0) {
            const firstNewline = text.indexOf('\n');
            if (firstNewline >= 0) {
                text = text.slice(firstNewline + 1);
            }
        }
        const lines = text.trim().split(/\r?\n/);
        return lines[lines.length - 1] || '';
    } catch (e) {
        return '';
    }
}

/**
 * Reads and parses trailing JSONL transcript entries efficiently without loading the full file.
 * Automatically discards any partial leading line when reading from a byte offset > 0.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ entries: Array<Object>, truncated: boolean }}
 */
function getTailEntries(filePath, maxBytes = 262144) {
    try {
        const stat = fs.statSync(filePath);
        if (stat.size === 0) return { entries: [], truncated: false };

        let targetBytes = Math.min(maxBytes, stat.size);
        let text = '';
        let startOffset = stat.size - targetBytes;

        for (let attempt = 0; attempt < 2; attempt++) {
            const buffer = Buffer.alloc(targetBytes);
            const fd = fs.openSync(filePath, 'r');
            try {
                fs.readSync(fd, buffer, 0, targetBytes, startOffset);
            } finally {
                fs.closeSync(fd);
            }
            text = buffer.toString('utf8');
            if (startOffset === 0) break;

            const firstNewline = text.indexOf('\n');
            if (firstNewline >= 0) {
                text = text.slice(firstNewline + 1);
                break;
            }

            // Single very large final line: expand window once up to 1MB
            const expanded = Math.min(stat.size, targetBytes * 4);
            if (expanded === targetBytes) break;
            targetBytes = expanded;
            startOffset = stat.size - targetBytes;
        }

        const entries = [];
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                entries.push(JSON.parse(trimmed));
            } catch (e) {
                // Skip malformed JSON line
            }
        }

        return {
            entries,
            truncated: startOffset > 0
        };
    } catch (e) {
        return { entries: [], truncated: false };
    }
}

/**
 * Extracts a concise session topic from the opening lines of a transcript.
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {string}
 */
function extractSessionTopic(filePath, maxBytes = 8192) {
    try {
        const stat = fs.statSync(filePath);
        if (stat.size === 0) return 'Empty chat session';
        const bufferSize = Math.min(maxBytes, stat.size);
        const buffer = Buffer.alloc(bufferSize);
        const fd = fs.openSync(filePath, 'r');
        let bytesRead = 0;
        try {
            bytesRead = fs.readSync(fd, buffer, 0, bufferSize, 0);
        } finally {
            fs.closeSync(fd);
        }
        const text = buffer.toString('utf8', 0, bytesRead);
        const lines = text.split(/\r?\n/);
        for (const line of lines) {
            if (!line.trim()) continue;
            try {
                const item = JSON.parse(line);
                if (item.content && (item.type === 'USER_INPUT' || item.source === 'USER_EXPLICIT' || item.type === 'SYSTEM_MESSAGE')) {
                    let cleaned = item.content;
                    const reqMatch = cleaned.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
                    if (reqMatch) {
                        cleaned = reqMatch[1];
                    } else if (item.type === 'SYSTEM_MESSAGE' && /\[Message\][\s\S]*?\bcontent=/i.test(cleaned)) {
                        const sysMatch = cleaned.match(/\[Message\][\s\S]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i);
                        if (sysMatch) cleaned = sysMatch[1];
                    }
                    cleaned = cleaned
                        .replace(/<[^>]+>/g, ' ')
                        .replace(/[*_#`]+/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim();
                    if (cleaned.length > 5) {
                        return cleaned.slice(0, 65);
                    }
                }
            } catch (e) {
                // Ignore malformed JSON line
            }
        }
    } catch (e) {
        // Ignore read error
    }
    return 'Antigravity Chat Session';
}

/**
 * Checks whether a transcript entry represents a passive schedule/timer wait rather than active execution.
 * @param {Object} entry
 * @returns {boolean}
 */
function isPassiveTimerEntry(entry) {
    if (!entry || typeof entry.content !== 'string') return false;
    const descMatch = entry.content.match(TASK_DESCRIPTION_REGEX);
    return !!(descMatch && PASSIVE_TIMER_REGEX.test(descMatch[1].trim()));
}

/**
 * Checks whether a task ID belongs to the given conversation session.
 * Rejects task IDs embedded inside read_file transcripts from other sessions.
 * @param {string} taskId
 * @param {string} [convId]
 * @returns {boolean}
 */
function belongsToConversation(taskId, convId) {
    if (!taskId) return false;
    if (!convId || !taskId.includes('/')) return true;
    const prefix = taskId.split('/')[0];
    return prefix === convId;
}

/**
 * Tracks open and completed background tasks across trailing transcript entries.
 * Passive Timer/Cron schedules are separated so long standing crons do not veto OS sleep.
 * @param {Array<Object>} entries
 * @param {number} fallbackTimestampMs
 * @param {string} [convId]
 * @returns {{ openTasks: Map<string, Object>, completedTasks: Map<string, Object>, completedByLog: Map<string, number>, passiveTimerIds: Set<string>, passiveTimerLogs: Set<string> }}
 */
function extractBackgroundTaskState(entries, fallbackTimestampMs, convId = '') {
    const openTasks = new Map();
    const completedTasks = new Map();
    const completedByLog = new Map();
    const passiveTimerIds = new Set();
    const passiveTimerLogs = new Set();

    for (const entry of entries) {
        const content = typeof entry.content === 'string' ? entry.content : '';
        if (!content) continue;

        const entryMs = parseTimestampMs(entry.created_at) ?? fallbackTimestampMs;

        // 1. Detect background task launch (must be a RUNNING GENERIC tool result belonging to this session)
        const startMatch = (entry.type === 'GENERIC' && entry.status === 'RUNNING')
            ? content.match(TASK_START_ID_REGEX)
            : null;
        if (startMatch && belongsToConversation(startMatch[1], convId)) {
            const taskId = startMatch[1];
            const shortId = taskId.includes('/') ? taskId.split('/').pop() : taskId;
            const descMatch = content.match(TASK_DESCRIPTION_REGEX);
            const description = descMatch ? descMatch[1].trim() : '';
            const logMatch = content.match(TASK_LOG_PATH_REGEX);
            const logFile = logMatch ? logMatch[1] : `${shortId}.log`;

            if (PASSIVE_TIMER_REGEX.test(description)) {
                passiveTimerIds.add(taskId);
                passiveTimerLogs.add(logFile);
            } else {
                openTasks.set(taskId, {
                    id: taskId,
                    shortId,
                    description,
                    logFile,
                    createdAtMs: entryMs
                });
            }
        }

        // 2. Detect completion or cancellation via SYSTEM_MESSAGE notification
        TASK_FINISHED_REGEX.lastIndex = 0;
        let finishMatch;
        while ((finishMatch = TASK_FINISHED_REGEX.exec(content)) !== null) {
            const closedId = finishMatch[1];
            if (!belongsToConversation(closedId, convId)) continue;

            const outcome = (finishMatch[2] || '').toLowerCase();
            const canceled = TASK_CANCELED_OUTCOME_REGEX.test(outcome);
            const existing = openTasks.get(closedId);
            const shortId = closedId.includes('/') ? closedId.split('/').pop() : closedId;
            const logFile = existing ? existing.logFile : `${shortId}.log`;

            openTasks.delete(closedId);
            if (!passiveTimerIds.has(closedId)) {
                const prev = completedTasks.get(closedId);
                completedTasks.set(closedId, {
                    id: closedId,
                    logFile,
                    completedAtMs: prev ? Math.max(prev.completedAtMs, entryMs) : entryMs,
                    canceled: canceled || !!(prev && prev.canceled)
                });
                completedByLog.set(logFile, Math.max(completedByLog.get(logFile) || 0, entryMs));
            }
        }

        // 3. Detect terminal status via manage_task status/kill output
        MANAGE_TASK_TERMINAL_REGEX.lastIndex = 0;
        let manageMatch;
        while ((manageMatch = MANAGE_TASK_TERMINAL_REGEX.exec(content)) !== null) {
            const closedId = manageMatch[1];
            if (!belongsToConversation(closedId, convId)) continue;

            const outcome = (manageMatch[2] || '').toLowerCase();
            const canceled = /^(?:killed|cancell?ed)$/i.test(outcome);
            const existing = openTasks.get(closedId);
            const shortId = closedId.includes('/') ? closedId.split('/').pop() : closedId;
            const logFile = existing ? existing.logFile : `${shortId}.log`;

            openTasks.delete(closedId);
            if (!passiveTimerIds.has(closedId)) {
                const prev = completedTasks.get(closedId);
                completedTasks.set(closedId, {
                    id: closedId,
                    logFile,
                    completedAtMs: prev ? Math.max(prev.completedAtMs, entryMs) : entryMs,
                    canceled: canceled || !!(prev && prev.canceled)
                });
                completedByLog.set(logFile, Math.max(completedByLog.get(logFile) || 0, entryMs));
            }
        }
    }

    return {
        openTasks,
        completedTasks,
        completedByLog,
        passiveTimerIds,
        passiveTimerLogs
    };
}

/**
 * Reads `.system_generated/tasks/*.log` metadata for a session directory.
 * @param {string} tasksDir
 * @returns {Array<{ fileName: string, mtimeMs: number }>}
 */
function readTaskLogFiles(tasksDir) {
    if (!fs.existsSync(tasksDir)) return [];
    const logs = [];
    try {
        const items = fs.readdirSync(tasksDir, { withFileTypes: true });
        for (const item of items) {
            if (!item.isFile() || !item.name.toLowerCase().endsWith('.log')) continue;
            try {
                const stat = fs.statSync(path.join(tasksDir, item.name));
                logs.push({ fileName: item.name, mtimeMs: stat.mtimeMs });
            } catch (e) {
                // Skip unreadable log
            }
        }
    } catch (e) {
        return [];
    }
    return logs;
}

/**
 * Reads `.system_generated/messages/` to detect undelivered force-stop notices
 * and per-task completion/cancellation receipts written outside `transcript.jsonl`.
 * Antigravity freezes `transcript.jsonl` when a subagent or task is killed externally,
 * recording the cancellation in `messages/*.json` and `messages/undelivered/*`.
 * @param {string} messagesDir
 * @param {string} [convId]
 * @returns {{ unreadForceStopMs: number|null, latestForceStopMs: number|null, completedTasks: Array<{ id: string, shortId: string, logFile: string, completedAtMs: number, canceled: boolean }> }}
 */
function readMessageNotices(messagesDir, convId = '') {
    const result = {
        unreadForceStopMs: null,
        latestForceStopMs: null,
        completedTasks: []
    };
    if (!messagesDir || !fs.existsSync(messagesDir)) return result;

    let readMap = {};
    const readJsonPath = path.join(messagesDir, 'read.json');
    try {
        if (fs.existsSync(readJsonPath)) {
            const parsed = JSON.parse(fs.readFileSync(readJsonPath, 'utf8'));
            if (parsed && typeof parsed === 'object') {
                readMap = parsed;
            }
        }
    } catch (e) {
        // Ignore malformed read.json
    }

    const undeliveredIds = new Set();
    const undeliveredDir = path.join(messagesDir, 'undelivered');
    try {
        if (fs.existsSync(undeliveredDir)) {
            for (const entry of fs.readdirSync(undeliveredDir, { withFileTypes: true })) {
                if (entry.isFile()) {
                    undeliveredIds.add(entry.name);
                }
            }
        }
    } catch (e) {
        // Ignore unreadable undelivered directory
    }

    let items = [];
    try {
        items = fs.readdirSync(messagesDir, { withFileTypes: true });
    } catch (e) {
        return result;
    }

    for (const item of items) {
        if (!item.isFile() || !item.name.toLowerCase().endsWith('.json') || item.name === 'read.json') {
            continue;
        }

        const filePath = path.join(messagesDir, item.name);
        let msg;
        try {
            msg = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        } catch (e) {
            continue;
        }
        if (!msg || typeof msg !== 'object' || typeof msg.content !== 'string') continue;

        const msgId = (typeof msg.id === 'string' && msg.id) ? msg.id : item.name.slice(0, -5);
        const isUnread = undeliveredIds.has(msgId) || readMap[msgId] !== true;
        const sender = typeof msg.sender === 'string' ? msg.sender.trim() : '';

        let msgMs = parseTimestampMs(msg.timestamp);
        if (msgMs === null) {
            try {
                msgMs = fs.statSync(filePath).mtimeMs;
            } catch (e) {
                msgMs = 0;
            }
        }

        // System-level force cancellation stops all subagents and background tasks of this recipient session
        const recipientMatches = !msg.recipient || !convId || msg.recipient === convId;
        const isSystemSender = !sender || sender.toLowerCase() === 'system';
        if (recipientMatches && isSystemSender && FORCE_STOP_NOTICE_REGEX.test(msg.content)) {
            result.latestForceStopMs = result.latestForceStopMs === null
                ? msgMs
                : Math.max(result.latestForceStopMs, msgMs);
            if (isUnread) {
                result.unreadForceStopMs = result.unreadForceStopMs === null
                    ? msgMs
                    : Math.max(result.unreadForceStopMs, msgMs);
            }
        }

        // Only inspect the first line (header) so task stdout text cannot spoof task completions
        const firstLine = msg.content.split(/\r?\n/, 1)[0] || '';
        TASK_FINISHED_REGEX.lastIndex = 0;
        const finishMatch = TASK_FINISHED_REGEX.exec(firstLine);
        if (finishMatch) {
            const closedId = finishMatch[1];
            const outcome = (finishMatch[2] || '').toLowerCase();
            const senderMatchesTask = !sender || !sender.includes('/task-') || sender === closedId;
            if (senderMatchesTask && belongsToConversation(closedId, convId)) {
                const shortId = closedId.includes('/') ? closedId.split('/').pop() : closedId;
                result.completedTasks.push({
                    id: closedId,
                    shortId,
                    logFile: `${shortId}.log`,
                    completedAtMs: msgMs,
                    canceled: TASK_CANCELED_OUTCOME_REGEX.test(outcome)
                });
            }
        }
    }

    return result;
}

/**
 * Inspects trailing entries to detect an incomplete parallel or single `tool_calls` batch.
 * In Antigravity, when parallel tools run (e.g. `update_focus` + `run_command`), completed tools
 * append `GENERIC` entries immediately while remaining tools wait for approval or completion.
 * @param {Array<Object>} entries
 * @param {number} fallbackTimestampMs
 * @returns {{ pendingToolCalls: Array<Object>, batchCreatedMs: number|null }}
 */
function findPendingToolBatch(entries, fallbackTimestampMs) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return { pendingToolCalls: [], batchCreatedMs: null };
    }

    const last = entries[entries.length - 1];
    if (last.type === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : [];
        return {
            pendingToolCalls: toolCalls,
            batchCreatedMs: toolCalls.length > 0 ? (parseTimestampMs(last.created_at) ?? fallbackTimestampMs) : null
        };
    }

    if (last.type !== 'GENERIC') {
        return { pendingToolCalls: [], batchCreatedMs: null };
    }

    const genericEntries = [];
    let plannerIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.type === 'GENERIC') {
            genericEntries.unshift(e);
            continue;
        }
        if (e.type === 'PLANNER_RESPONSE') {
            plannerIdx = i;
        }
        break;
    }

    if (plannerIdx < 0) {
        return { pendingToolCalls: [], batchCreatedMs: null };
    }

    const planner = entries[plannerIdx];
    const toolCalls = Array.isArray(planner.tool_calls) ? planner.tool_calls : [];
    if (toolCalls.length === 0 || genericEntries.length >= toolCalls.length) {
        return { pendingToolCalls: [], batchCreatedMs: null };
    }

    const remaining = [...toolCalls];
    const isMetaTool = (tc) => !!(tc && (tc.name === 'update_focus' || tc.name === 'update_steps' || tc.name === 'ask_question'));
    const isApprovalCandidate = (tc) => {
        if (!tc) return false;
        const val = tc.args && tc.args.BypassSandbox;
        return val === true || val === 'true' || val === '"true"'
            || tc.name === 'run_command' || tc.name === 'edit_file' || tc.name === 'write_file';
    };

    for (const g of genericEntries) {
        const gContent = typeof g.content === 'string' ? g.content : '';
        let removeIdx = -1;

        if (g.status === 'RUNNING' || /Command exited with code|No output from the command|Tool is running as a background task/i.test(gContent)) {
            removeIdx = remaining.findIndex((tc) => tc && tc.name === 'run_command');
        } else if (/\bOK\s*$/.test(gContent.trim())) {
            removeIdx = remaining.findIndex(isMetaTool);
        }

        if (removeIdx < 0) {
            removeIdx = remaining.findIndex((tc) => !isApprovalCandidate(tc));
        }
        if (removeIdx < 0) {
            removeIdx = 0;
        }
        if (remaining.length > 0) {
            remaining.splice(removeIdx, 1);
        }
    }

    return {
        pendingToolCalls: remaining,
        batchCreatedMs: parseTimestampMs(planner.created_at) ?? fallbackTimestampMs
    };
}

/**
 * Evaluates whether a single Antigravity conversation is currently active.
 * Consolidates timeouts into two non-conflicting tiers:
 * - `maxApprovalAgeSec` (60s): human-gated approvals (`BypassSandbox`, pending `edit_file`/`write_file`, unbackgrounded `run_command`).
 * - `maxActiveAgeSec` (600s): active machine execution (model thinking, compaction, sync non-approval tools, `RUNNING` status, silent tasks).
 * Explicit `ask_question` prompts transition to idle immediately (0s); streaming `.log` tasks remain active indefinitely.
 * @param {Object} params
 * @param {string} params.convId
 * @param {string} params.transcriptPath
 * @param {string} params.tasksDir
 * @param {string} [params.messagesDir]
 * @param {Object} [params.options]
 * @returns {Object|null}
 */
function inspectAntigravitySession({ convId, transcriptPath, tasksDir, messagesDir, options = {}, ignoredTasks = null }) {
    const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
    const legacyTranscriptAge = typeof options.maxTranscriptAgeSec === 'number' ? options.maxTranscriptAgeSec : null;
    const maxApprovalAgeSec = typeof options.maxApprovalAgeSec === 'number'
        ? options.maxApprovalAgeSec
        : (legacyTranscriptAge !== null ? Math.min(legacyTranscriptAge, 60) : 60);
    const maxActiveAgeSec = typeof options.maxActiveAgeSec === 'number'
        ? options.maxActiveAgeSec
        : (legacyTranscriptAge !== null ? legacyTranscriptAge : 600);
    const maxToolAgeSec = typeof options.maxToolAgeSec === 'number' ? options.maxToolAgeSec : maxActiveAgeSec;
    const maxRunningStatusAgeSec = typeof options.maxRunningStatusAgeSec === 'number' ? options.maxRunningStatusAgeSec : maxActiveAgeSec;
    const maxThinkingAgeSec = typeof options.maxThinkingAgeSec === 'number' ? options.maxThinkingAgeSec : maxActiveAgeSec;
    const maxBackgroundTaskAgeSec = typeof options.maxBackgroundTaskAgeSec === 'number' ? options.maxBackgroundTaskAgeSec : maxActiveAgeSec;
    const recentTaskLogSec = typeof options.recentTaskLogSec === 'number' ? options.recentTaskLogSec : 30;
    const recentTouchSec = typeof options.recentTouchSec === 'number' ? options.recentTouchSec : 15;
    const runCommandApprovalGraceSec = typeof options.runCommandApprovalGraceSec === 'number' ? options.runCommandApprovalGraceSec : 12;
    const fileEditApprovalGraceSec = typeof options.fileEditApprovalGraceSec === 'number' ? options.fileEditApprovalGraceSec : 5;
    const maxTailBytes = typeof options.maxTailBytes === 'number' ? options.maxTailBytes : 262144;

    const stat = fs.statSync(transcriptPath);
    const transcriptAgeSec = Math.max(0, Math.round((now - stat.mtimeMs) / 1000));

    // Fast skip for historical sessions older than 24h
    if (transcriptAgeSec > 86400) return null;

    const taskLogFiles = readTaskLogFiles(tasksDir);
    const maxLogWatchSec = Math.max(recentTaskLogSec, maxBackgroundTaskAgeSec);
    const hasPotentiallyLiveLog = taskLogFiles.some((f) => Math.max(0, Math.round((now - f.mtimeMs) / 1000)) <= maxLogWatchSec);
    const maxOverallAgeSec = Math.max(
        maxApprovalAgeSec,
        maxToolAgeSec,
        maxRunningStatusAgeSec,
        maxThinkingAgeSec,
        maxBackgroundTaskAgeSec
    );

    if (transcriptAgeSec > maxOverallAgeSec && !hasPotentiallyLiveLog && !ignoredTasks) {
        return null;
    }

    // Surface read permission failures (e.g. sandbox EPERM) to caller instead of returning empty tail
    fs.accessSync(transcriptPath, fs.constants.R_OK);

    const { entries } = getTailEntries(transcriptPath, maxTailBytes);
    if (entries.length === 0) return null;

    const last = entries[entries.length - 1];
    const taskState = extractBackgroundTaskState(entries, stat.mtimeMs, convId);

    const resolvedMessagesDir = messagesDir || path.join(path.dirname(path.dirname(transcriptPath)), 'messages');
    const messageNotices = readMessageNotices(resolvedMessagesDir, convId);
    for (const msgTask of messageNotices.completedTasks) {
        if (taskState.passiveTimerIds.has(msgTask.id)) continue;
        const open = taskState.openTasks.get(msgTask.id);
        if (open && msgTask.completedAtMs > 0 && msgTask.completedAtMs < open.createdAtMs - 5000) {
            continue;
        }
        taskState.openTasks.delete(msgTask.id);
        const prev = taskState.completedTasks.get(msgTask.id);
        const completedAtMs = prev ? Math.max(prev.completedAtMs, msgTask.completedAtMs) : msgTask.completedAtMs;
        const logFile = open ? open.logFile : msgTask.logFile;
        taskState.completedTasks.set(msgTask.id, {
            id: msgTask.id,
            logFile,
            completedAtMs,
            canceled: !!(msgTask.canceled || (prev && prev.canceled))
        });
        taskState.completedByLog.set(logFile, Math.max(taskState.completedByLog.get(logFile) || 0, completedAtMs));
    }

    const logMtimeByName = new Map();
    const activeTaskLogs = [];
    for (const logFile of taskLogFiles) {
        logMtimeByName.set(logFile.fileName, logFile.mtimeMs);

        if (taskState.passiveTimerLogs.has(logFile.fileName)) continue;

        const completedAtMs = taskState.completedByLog.get(logFile.fileName);
        if (completedAtMs !== undefined && logFile.mtimeMs <= completedAtMs + 5000) {
            continue;
        }

        const logAgeSec = Math.max(0, Math.round((now - logFile.mtimeMs) / 1000));
        if (logAgeSec <= recentTaskLogSec) {
            activeTaskLogs.push({ fileName: logFile.fileName, ageSec: logAgeSec });
        }
    }
    activeTaskLogs.sort((a, b) => a.ageSec - b.ageSec);

    // If session has an unread system force-stop notice and no newer turn or non-canceled log arrived, it is stopped/idle
    if (messageNotices.unreadForceStopMs !== null) {
        const lastCreatedMs = parseTimestampMs(last.created_at);
        const revivedByTranscript = lastCreatedMs !== null
            ? lastCreatedMs > messageNotices.unreadForceStopMs
            : stat.mtimeMs > messageNotices.unreadForceStopMs + 5000;
        const hasLogAfterForceStop = activeTaskLogs.some(
            (l) => (logMtimeByName.get(l.fileName) || 0) > messageNotices.unreadForceStopMs + 5000
        );
        if (!revivedByTranscript && !hasLogAfterForceStop) {
            return null;
        }
    }

    const activeOpenTasks = [];
    for (const task of taskState.openTasks.values()) {
        const taskAgeSec = Math.max(0, Math.round((now - task.createdAtMs) / 1000));
        const logMtimeMs = logMtimeByName.get(task.logFile);
        const logAgeSec = logMtimeMs !== undefined ? Math.max(0, Math.round((now - logMtimeMs) / 1000)) : null;

        // Tasks created before a force-stop notice were killed unless their log wrote actively afterward
        if (messageNotices.latestForceStopMs !== null && task.createdAtMs <= messageNotices.latestForceStopMs) {
            const logAfterForceStop = logMtimeMs !== undefined && logMtimeMs > messageNotices.latestForceStopMs + 5000;
            if (!logAfterForceStop) continue;
        }

        // Keep streaming builds alive while log updates periodically; expire silent/orphaned tasks after maxBackgroundTaskAgeSec
        const silentAgeSec = logAgeSec !== null ? Math.min(taskAgeSec, logAgeSec) : taskAgeSec;
        if (silentAgeSec <= maxBackgroundTaskAgeSec || (logAgeSec !== null && logAgeSec <= recentTaskLogSec)) {
            activeOpenTasks.push({
                ...task,
                taskAgeSec,
                logAgeSec
            });
        } else if (ignoredTasks) {
            ignoredTasks.push({
                convId,
                shortConvId: convId.slice(0, 8),
                id: task.id,
                shortId: task.shortId,
                description: task.description,
                logFile: task.logFile,
                silentAgeSec,
                reason: silentAgeSec >= 60 ? `silent for ${Math.round(silentAgeSec / 60)}m` : `silent for ${silentAgeSec}s`
            });
        }
    }

    const { pendingToolCalls, batchCreatedMs } = findPendingToolBatch(entries, stat.mtimeMs);
    const hasToolCalls = pendingToolCalls.length > 0;
    const toolAgeSec = (last.type === 'GENERIC' && batchCreatedMs !== null)
        ? Math.max(0, Math.round((now - batchCreatedMs) / 1000))
        : transcriptAgeSec;
    const isAskQuestion = hasToolCalls && pendingToolCalls.every((tc) => tc && tc.name === 'ask_question');
    const isBypassApprovalArg = (tc) => {
        if (!tc || !tc.args) return false;
        const val = tc.args.BypassSandbox;
        return val === true || val === 'true' || val === '"true"';
    };
    const isFileEditTool = (tc) => !!(tc && (tc.name === 'edit_file' || tc.name === 'write_file'));
    const isRunCommandTool = (tc) => !!(tc && tc.name === 'run_command');

    const bypassTool = hasToolCalls ? pendingToolCalls.find(isBypassApprovalArg) : null;
    const runCommandTool = hasToolCalls ? pendingToolCalls.find(isRunCommandTool) : null;
    const fileEditTool = hasToolCalls ? pendingToolCalls.find(isFileEditTool) : null;
    const nonApprovalTool = hasToolCalls
        ? pendingToolCalls.find((tc) => tc && tc.name !== 'ask_question' && !isBypassApprovalArg(tc) && !isRunCommandTool(tc) && !isFileEditTool(tc))
        : null;

    const isApprovalGatedBatch = !!(bypassTool || ((runCommandTool || fileEditTool) && !nonApprovalTool));
    const effectiveToolMaxAgeSec = isApprovalGatedBatch ? maxApprovalAgeSec : maxToolAgeSec;

    let needsApproval = false;
    let approvalTool = null;
    if (bypassTool) {
        needsApproval = true;
        approvalTool = bypassTool;
    } else if (runCommandTool && toolAgeSec > runCommandApprovalGraceSec && !nonApprovalTool) {
        needsApproval = true;
        approvalTool = runCommandTool;
    } else if (fileEditTool && toolAgeSec > fileEditApprovalGraceSec && !nonApprovalTool) {
        needsApproval = true;
        approvalTool = fileEditTool;
    }

    const lastStartMatch = (last.type === 'GENERIC' && last.status === 'RUNNING' && typeof last.content === 'string')
        ? last.content.match(TASK_START_ID_REGEX)
        : null;
    const lastTaskId = (lastStartMatch && belongsToConversation(lastStartMatch[1], convId)) ? lastStartMatch[1] : null;
    const lastCompletedTask = lastTaskId ? taskState.completedTasks.get(lastTaskId) : null;
    const isLastCompletedTask = !!lastCompletedTask;
    const isLastCanceledTask = !!(lastCompletedTask && lastCompletedTask.canceled);
    const isLastForceStopSystemMsg = last.type === 'SYSTEM_MESSAGE'
        && typeof last.content === 'string'
        && /sender\s*=\s*system\b/i.test(last.content)
        && FORCE_STOP_NOTICE_REGEX.test(last.content);

    const isPassiveLastTimer = isPassiveTimerEntry(last);
    const isToolRunning = hasToolCalls
        && !isAskQuestion
        && toolAgeSec <= effectiveToolMaxAgeSec;
    const isRunningStatus = last.status === 'RUNNING'
        && !isPassiveLastTimer
        && !isAskQuestion
        && !isLastCompletedTask
        && !(hasToolCalls && !isToolRunning)
        && transcriptAgeSec <= maxRunningStatusAgeSec;
    const hasOpenBackgroundTask = activeOpenTasks.length > 0;
    const hasActiveTaskLog = activeTaskLogs.length > 0;
    const isAwaitingModelResponse = (
        last.type === 'GENERIC'
        || last.type === 'SYSTEM_MESSAGE'
        || last.type === 'CHECKPOINT'
        || last.type === 'USER_INPUT'
        || last.source === 'USER_EXPLICIT'
    )
        && !(last.type === 'GENERIC' && (isPassiveLastTimer || isLastCanceledTask))
        && !isLastForceStopSystemMsg
        && !(hasToolCalls && !isToolRunning)
        && transcriptAgeSec <= maxThinkingAgeSec;
    const isRecentTouch = transcriptAgeSec < recentTouchSec
        && !isAskQuestion
        && !isLastCanceledTask
        && !isLastForceStopSystemMsg
        && !(hasToolCalls && !isToolRunning);

    if (!isToolRunning && !isRunningStatus && !hasOpenBackgroundTask && !hasActiveTaskLog && !isAwaitingModelResponse && !isRecentTouch) {
        return null;
    }

    const topic = extractSessionTopic(transcriptPath);
    let toolName = null;
    if (isToolRunning) {
        if (approvalTool && approvalTool.name) {
            toolName = approvalTool.name;
        } else if (runCommandTool) {
            toolName = 'run_command';
        } else if (pendingToolCalls[0] && pendingToolCalls[0].name) {
            toolName = pendingToolCalls[0].name;
        }
    }

    let state = 'processing';
    if (isToolRunning) {
        state = needsApproval
            ? `awaiting approval for "${toolName}"`
            : `running tool "${toolName}"`;
    } else if (hasOpenBackgroundTask) {
        const latestTask = activeOpenTasks[activeOpenTasks.length - 1];
        state = `running background task "${latestTask.shortId}"`;
    } else if (hasActiveTaskLog) {
        state = `active task log "${activeTaskLogs[0].fileName}"`;
    } else if (isRunningStatus) {
        state = 'active operation in progress';
    } else if (isAwaitingModelResponse) {
        state = last.type === 'CHECKPOINT'
            ? 'resuming after compaction'
            : 'model generating response';
    } else if (isRecentTouch) {
        state = 'active turn in progress';
    }

    let ageSec = transcriptAgeSec;
    let lastActivityMs = stat.mtimeMs;
    if (activeTaskLogs.length > 0) {
        ageSec = Math.min(ageSec, activeTaskLogs[0].ageSec);
        const topLogMs = logMtimeByName.get(activeTaskLogs[0].fileName);
        if (topLogMs && topLogMs > lastActivityMs) {
            lastActivityMs = topLogMs;
        }
    }
    for (const t of activeOpenTasks) {
        if (t.logAgeSec !== null) {
            ageSec = Math.min(ageSec, t.logAgeSec);
            const taskLogMs = logMtimeByName.get(t.logFile);
            if (taskLogMs && taskLogMs > lastActivityMs) {
                lastActivityMs = taskLogMs;
            }
        }
    }

    return {
        harness: 'antigravity',
        id: convId,
        shortId: convId.slice(0, 8),
        step: last.step_index || 0,
        ageSec,
        lastActivityAt: new Date(lastActivityMs).toISOString(),
        state,
        tool: toolName,
        topic
    };
}

/**
 * Resolves the self-exclusion ID for the current active session.
 * Prevents self-deadlock where the invoking agent detects its own active turn.
 * @param {Object} options
 * @returns {string}
 */
function resolveExcludedSessionId(options = {}) {
    return (
        options.excludeSession ||
        options.currentConversationId ||
        process.env.AGENT_ZZZ_EXCLUDE_SESSION ||
        process.env.ANTIGRAVITY_CONVERSATION_ID ||
        ''
    );
}

/**
 * Scans Google Antigravity brain transcripts for actively executing sessions and records
 * any permission/access errors (`EPERM` / `EACCES`, e.g. when running inside an isolated sandbox).
 * @param {Object} [options]
 * @returns {{ sessions: Array<Object>, permissionDeniedCount: number, unreadableCount: number }}
 */
function auditAntigravitySessions(options = {}) {
    const appDataDir = options.appDataDir || process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
    const brainDir = path.join(appDataDir, 'brain');
    const excludedId = resolveExcludedSessionId(options);

    const report = {
        sessions: [],
        ignoredTasks: [],
        permissionDeniedCount: 0,
        unreadableCount: 0
    };

    try {
        fs.statSync(brainDir);
    } catch (e) {
        if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
            report.permissionDeniedCount++;
            report.unreadableCount++;
        }
        return report;
    }

    let entries = [];
    try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch (e) {
        if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
            report.permissionDeniedCount++;
            report.unreadableCount++;
        }
        return report;
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;

        // Deterministic self-exclusion
        if (excludedId && convId === excludedId) continue;

        const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        try {
            fs.statSync(transcriptPath);
        } catch (e) {
            if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
                report.permissionDeniedCount++;
                report.unreadableCount++;
            }
            continue;
        }

        const tasksDir = path.join(brainDir, convId, '.system_generated', 'tasks');
        const messagesDir = path.join(brainDir, convId, '.system_generated', 'messages');

        try {
            const session = inspectAntigravitySession({
                convId,
                transcriptPath,
                tasksDir,
                messagesDir,
                options,
                ignoredTasks: report.ignoredTasks
            });
            if (session) {
                report.sessions.push(session);
            }
        } catch (e) {
            report.unreadableCount++;
            if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
                report.permissionDeniedCount++;
            }
        }
    }

    return report;
}

/**
 * Scans Google Antigravity brain transcripts for actively executing sessions.
 * @param {Object} options
 * @returns {Array<Object>}
 */
function findActiveAntigravitySessions(options = {}) {
    return auditAntigravitySessions(options).sessions;
}

/**
 * Aggregates active agent sessions and telemetry permission diagnostics across adapters.
 * v0.1 focuses on Antigravity; modularized for Claude Code / Cursor / Crush in v0.2+.
 * @param {Object} [options]
 * @returns {{ sessions: Array<Object>, permissionDeniedCount: number, unreadableCount: number }}
 */
function auditSessions(options = {}) {
    const adapters = [auditAntigravitySessions];
    const aggregate = {
        sessions: [],
        ignoredTasks: [],
        permissionDeniedCount: 0,
        unreadableCount: 0
    };
    for (const adapter of adapters) {
        const res = adapter(options);
        aggregate.sessions = aggregate.sessions.concat(res.sessions);
        if (Array.isArray(res.ignoredTasks)) {
            aggregate.ignoredTasks = aggregate.ignoredTasks.concat(res.ignoredTasks);
        }
        aggregate.permissionDeniedCount += res.permissionDeniedCount;
        aggregate.unreadableCount += res.unreadableCount;
    }
    if (options && typeof options._diagnostics === 'object' && options._diagnostics !== null) {
        options._diagnostics.permissionDeniedCount = aggregate.permissionDeniedCount;
        options._diagnostics.unreadableCount = aggregate.unreadableCount;
        options._diagnostics.ignoredTasks = aggregate.ignoredTasks;
    }
    return aggregate;
}

/**
 * Aggregates active agent sessions across supported telemetry adapters.
 * @param {Object} options
 * @returns {Array<Object>}
 */
function findActiveSessions(options = {}) {
    return auditSessions(options).sessions;
}

module.exports = {
    parseTimestampMs,
    getLastLine,
    getTailEntries,
    extractSessionTopic,
    isPassiveTimerEntry,
    belongsToConversation,
    extractBackgroundTaskState,
    readTaskLogFiles,
    readMessageNotices,
    findPendingToolBatch,
    inspectAntigravitySession,
    resolveExcludedSessionId,
    auditAntigravitySessions,
    findActiveAntigravitySessions,
    auditSessions,
    findActiveSessions
};
