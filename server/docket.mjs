#!/usr/bin/env node
/* THE WORKER'S SIDE OF DOCKET: what an agent, or a script, sees of the events
 * an application posted, and how it says what it did of each. One file, no
 * dependency but time.mjs beside it.
 *
 *   a command    `docket`, `docket done ID` (bin/docket.mjs imports this file)
 *   MCP          `node docket.mjs [--dir FOLDER]`: the same verbs as tools, over
 *                standard input and output (JSON-RPC 2.0, one message per line)
 *
 * An event waits until the worker says what it did of it: done, or failed and
 * why. Nothing else takes it out. The worker may also set itself reminders
 * (at a time, in a while, by a cron line), which the application's tick turns
 * into events when they come due.
 *
 * THE FOLDER (docs/protocol.md):
 *   events.jsonl     the application's: what happened
 *   acks.jsonl       the worker's: what it did of each event
 *   plans.jsonl      the worker's: the reminders it set, and took back
 *   plans-off.jsonl  the application's: the reminders the person took back
 *   restart-asked    the worker's: it asks to be restarted (fresh: a new session), taken away by the application
 */
import { appendFileSync, readFileSync, writeFileSync, renameSync, mkdirSync, statSync, lstatSync, realpathSync, openSync, readSync, closeSync, constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { zoneOf, isZone, parseWhen, parseIn, parseCron, nextCron, lastCron, wall } from './time.mjs';

export const VERSION = '0.1.6-next.1';
export const FOLDER = '.docket';
export const TEXT_MAX = 500;
export const NOTE_MAX = 1000;
export const DATA_MAX = 4096;
export const ID_SHOWN = 8;
/* A reminder is at most this far away. */
export const AHEAD_MAX_MS = 366 * 86_400_000;
export const PLANS_MAX = 100;
export const LISTED_MAX = 50;
export const WAKE = 'You have something to handle: run "docket".';
/* A RESTART ASKED (18-12): one small file, replaced by each request, removed by the application when it acts. */
export const RESTART = 'restart-asked';
/* Small enough that the application can give both back word for word in one event (TEXT_MAX): more goes in the handoff file. */
export const HANDOFF_NOTE_MAX = 200;
export const PATH_MAX = 160;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/u;
/* A note for the next session: one line, cleaned of what a screen obeys. */
export const noteOf = (text, max) => oneLine(text, max);

const NOT_SHOWN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/gu;
export const oneLine = (text, max) => String(text ?? '').replace(/\r/g, '').replace(NOT_SHOWN, '').replace(/\s+/g, ' ').trim().slice(0, max);
const parsed = (line) => { try { const j = JSON.parse(line); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
/* The lines of one file of the folder: never through a link; one that does not parse is skipped. */
/* READ ONCE, THEN ONLY WHAT WAS ADDED (18-11: the server read every awake conversation's events and acks whole
   every 5 s; they only grow): per file, where it was read up to; grown, only its new bytes; replaced or shrunk,
   read again whole. The list given is the one kept: read it, never change it. */
export const LINES_KEPT = 512;
const kept = new Map();
export function lines(file) {
    let info;
    try { info = lstatSync(file); } catch { kept.delete(file); return []; }
    if (info.isSymbolicLink() || !info.isFile()) { kept.delete(file); return []; }
    let k = kept.get(file);
    if (k && (k.ino !== info.ino || k.dev !== info.dev || info.size < k.offset)) k = undefined;
    if (k && info.size === k.size && info.mtimeMs === k.mtimeMs) return k.rows;
    if (!k) k = { ino: info.ino, dev: info.dev, offset: 0, rows: [], size: 0, mtimeMs: 0 };
    try {
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const want = info.size - k.offset;
            const buf = Buffer.alloc(Math.max(0, want));
            let got = 0;
            while (got < want) { const n = readSync(fd, buf, got, want - got, k.offset + got); if (n <= 0) break; got += n; }
            const end = buf.subarray(0, got).lastIndexOf(0x0a);
            if (end >= 0) {
                for (const line of buf.subarray(0, end).toString('utf8').split('\n')) { if (!line) continue; const j = parsed(line); if (j) k.rows.push(j); }
                k.offset += end + 1;
            }
            k.size = k.offset + (end >= 0 ? got - end - 1 : got); k.mtimeMs = info.mtimeMs;
        } finally { closeSync(fd); }
    } catch { kept.delete(file); return []; }
    kept.delete(file); kept.set(file, k);
    if (kept.size > LINES_KEPT) kept.delete(kept.keys().next().value);
    return k.rows;
}
const isFolder = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/* The folder: `dir`, else $DOCKET_DIR, else the nearest .docket from `from` up. */
export function findFolder({ dir, env = process.env, from = process.cwd() } = {}) {
    if (dir) return resolve(dir);
    if (env.DOCKET_DIR) return resolve(env.DOCKET_DIR);
    for (let at = resolve(from); ; at = dirname(at)) {
        if (isFolder(join(at, FOLDER))) return join(at, FOLDER);
        if (dirname(at) === at) return null;
    }
}

/* The id of the event a plan gives for the time it is due: the same every time it is reckoned. */
export const eventIdOf = (plan, due) => createHash('sha256').update(`${plan}\n${due}`).digest('hex').slice(0, 32);

/* EVERYTHING IN THE FOLDER, as both sides see it. `now`: milliseconds. */
export function state(dir, { now = Date.now() } = {}) {
    /* An event posted twice (two sides ticked at once) is one: the first. */
    const seen = new Set();
    const events = lines(join(dir, 'events.jsonl')).filter((e) => typeof e.id === 'string' && e.id && !seen.has(e.id) && seen.add(e.id));
    const acks = new Map();
    for (const a of lines(join(dir, 'acks.jsonl'))) {
        if ((a.kind === 'done' || a.kind === 'failed') && typeof a.event === 'string' && !acks.has(a.event)) acks.set(a.event, { kind: a.kind, note: oneLine(a.note, NOTE_MAX), at: String(a.at ?? '') });
    }
    const off = new Map();
    for (const o of [...lines(join(dir, 'plans.jsonl')).filter((x) => x.kind === 'cancel').map((x) => ({ ...x, by: 'worker' })), ...lines(join(dir, 'plans-off.jsonl')).map((x) => ({ ...x, by: 'person' }))]) {
        if (typeof o.plan === 'string' && !off.has(o.plan)) off.set(o.plan, { at: String(o.at ?? ''), by: o.by });
    }
    const plans = lines(join(dir, 'plans.jsonl')).filter((p) => p.kind === 'plan' && typeof p.id === 'string').map((p) => {
        const tz = isZone(p.tz) ? p.tz : 'UTC';
        const plan = { id: p.id, set: String(p.at ?? ''), text: oneLine(p.text, TEXT_MAX), tz, ...(off.has(p.id) ? { off: off.get(p.id) } : {}) };
        if (typeof p.cron === 'string') { const c = parseCron(p.cron); if (!c) return null; plan.cron = p.cron; plan.next = off.has(p.id) ? null : nextCron(c, now - 1, tz); }
        else { const due = Date.parse(p.due); if (!Number.isFinite(due)) return null; plan.due = due; plan.next = off.has(p.id) ? null : due; }
        return plan;
    }).filter(Boolean);
    const all = events.map((e) => ({ id: e.id, at: String(e.at ?? ''), from: oneLine(e.from, 40), kind: oneLine(e.kind, 40), text: oneLine(e.text, TEXT_MAX),
        ...(e.data && typeof e.data === 'object' && !Array.isArray(e.data) ? { data: e.data } : {}), ...(typeof e.plan === 'string' ? { plan: e.plan, due: String(e.due ?? '') } : {}),
        ...(e.late ? { late: true } : {}), state: acks.get(e.id)?.kind ?? 'waiting', ...(acks.has(e.id) ? { ack: acks.get(e.id) } : {}) }));
    return { events: all, plans, waiting: all.filter((e) => e.state === 'waiting').length };
}

/* An id given whole or by its first characters: the one it names, or why not. */
function pick(list, given, what) {
    const id = oneLine(given, 100).replace(/^\[|\]$/g, '');
    if (id.length < ID_SHOWN) throw new Error(`give the id of the ${what}, as "docket" shows it (${ID_SHOWN} characters at least)`);
    const found = list.filter((x) => x.id.startsWith(id));
    if (found.length === 0) throw new Error(`no ${what} has the id ${id}`);
    if (found.length > 1) throw new Error(`several ${what}s start with ${id}: give more of it`);
    return found[0];
}
const stamp = (t, tz) => { const w = wall(t, tz); const p = (n) => String(n).padStart(2, '0'); return `${w.year}-${p(w.month)}-${p(w.day)} ${p(w.hour)}:${p(w.minute)} (${tz})`; };

/* THE VERBS, on one folder. */
export function verbs(dir, { env = process.env, now = () => Date.now(), cwd = process.cwd() } = {}) {
    const write = (file, entry) => { mkdirSync(dir, { recursive: true }); const id = randomUUID(); appendFileSync(join(dir, file), `${JSON.stringify({ id, at: new Date(now()).toISOString(), ...entry })}\n`); return id; };
    const ack = (kind, given, note) => {
        const s = state(dir, { now: now() });
        const event = pick(s.events, given, 'event');
        if (event.state !== 'waiting') throw new Error(`that event was said ${event.state} already`);
        write('acks.jsonl', { kind, event: event.id, note: oneLine(note, NOTE_MAX) });
        return event;
    };
    return {
        list() {
            const s = state(dir, { now: now() });
            const waiting = s.events.filter((e) => e.state === 'waiting');
            const plans = s.plans.filter((p) => !p.off && p.next !== null && !(p.due !== undefined && s.events.some((e) => e.plan === p.id)));
            const said = [];
            if (waiting.length === 0) said.push('Nothing waits.');
            else {
                said.push(`Waiting (${waiting.length}), oldest first; say what you did of each: docket done ID, or docket failed ID "why".`);
                const tz = zoneOf(env, dir);
                const when = (e) => (Number.isFinite(Date.parse(e.at)) ? stamp(Date.parse(e.at), tz).replace(/ \(.*\)$/, '') : '?');
                for (const e of waiting.slice(0, LISTED_MAX)) said.push(`  [${e.id.slice(0, ID_SHOWN)}] ${when(e)} ${e.from}/${e.kind}${e.late ? ' (late)' : ''}: ${e.text}${e.data ? `\n      data: ${JSON.stringify(e.data).slice(0, 500)}` : ''}`);
                if (waiting.length > LISTED_MAX) said.push(`  ... and ${waiting.length - LISTED_MAX} more`);
            }
            if (plans.length) {
                said.push(`Your reminders (${plans.length}); take one back with docket cancel ID:`);
                for (const p of plans) said.push(`  [${p.id.slice(0, ID_SHOWN)}] ${p.cron ? `"${p.cron}", next ${stamp(p.next, p.tz)}` : stamp(p.next, p.tz)}: ${p.text}`);
            }
            return said.join('\n');
        },
        done(id, note) { const e = ack('done', id, note); return `Done: ${e.text}`; },
        failed(id, why) {
            if (!oneLine(why, NOTE_MAX)) throw new Error('say why it could not be done');
            const e = ack('failed', id, why);
            return `Said failed: ${e.text}. The person is told.`;
        },
        /* { at } or { in } or { cron }, and the text the reminder will say. */
        remind({ at, in: after, cron, text } = {}) {
            const said = oneLine(text, TEXT_MAX);
            if (!said) throw new Error('say what the reminder is for');
            const given = [at, after, cron].filter((x) => x !== undefined && x !== null && x !== '').length;
            if (given !== 1) throw new Error('give one of: --at "2026-10-23 09:00", --in 2h, --cron "0 9 * * 1"');
            const s = state(dir, { now: now() });
            /* Only what is still to come counts (#529): a one-time reminder already given is no longer one. */
            const given1 = new Set(s.events.filter((e) => e.plan).map((e) => e.plan));
            if (s.plans.filter((p) => !p.off && p.next !== null && !(p.cron === undefined && given1.has(p.id))).length >= PLANS_MAX) throw new Error(`${PLANS_MAX} reminders at most: take one back first`);
            const tz = zoneOf(env, dir);
            if (cron) {
                const c = parseCron(cron);
                if (!c) throw new Error('a cron line is five fields: minute hour day month weekday ("0 9 * * 1": Mondays at 9:00)');
                const next = nextCron(c, now(), tz);
                if (next === null) throw new Error('that cron line never comes within a year');
                const id = write('plans.jsonl', { kind: 'plan', cron: String(cron).trim().split(/\s+/).join(' '), tz, text: said });
                return `Set [${id.slice(0, ID_SHOWN)}]: "${String(cron).trim()}", next ${stamp(next, tz)}.`;
            }
            const due = at ? parseWhen(at, tz) : (() => { const ms = parseIn(after); return ms === null ? null : now() + ms; })();
            if (due === null) throw new Error(at ? 'a time is "2026-10-23 09:00" (date, then hour)' : 'a delay is a number then m, h or d: 45m, 2h, 3d');
            if (due <= now()) throw new Error(`that time has passed: it is ${stamp(now(), tz)} now`);
            if (due - now() > AHEAD_MAX_MS) throw new Error('a reminder is at most a year away');
            const id = write('plans.jsonl', { kind: 'plan', due: new Date(due).toISOString(), tz, text: said });
            return `Set [${id.slice(0, ID_SHOWN)}]: ${stamp(due, tz)}.`;
        },
        cancel(id) {
            const s = state(dir, { now: now() });
            const plan = pick(s.plans, id, 'reminder');
            if (plan.off) return 'It was taken back already.';
            write('plans.jsonl', { kind: 'cancel', plan: plan.id });
            return `Taken back: ${plan.text}`;
        },
        /* ASKS THE APPLICATION TO RESTART IT (18-12), once its turn has ended: its last session taken up, or with
           `fresh` a new one, told first what this one leaves it (`note`, word for word; `handoff`, a file it reads first). */
        restart({ fresh = false, handoff, note } = {}) {
            const left = noteOf(note, HANDOFF_NOTE_MAX);
            let file = '';
            if (handoff !== undefined && handoff !== null && handoff !== '') {
                if (!fresh || typeof handoff !== 'string') throw new Error('a handoff goes with --fresh');
                file = resolve(cwd, handoff);
                if (file.length > PATH_MAX || CONTROL.test(file)) throw new Error('give a plain path for the handoff');
                let info; try { info = statSync(file); } catch { throw new Error(`no file ${file}: write your handoff first`); }
                if (!info.isFile()) throw new Error(`${file} is not a file`);
            }
            if (left && !fresh) throw new Error('a note goes with --fresh');
            if (String(note ?? '').trim().length > HANDOFF_NOTE_MAX) throw new Error(`a note is ${HANDOFF_NOTE_MAX} characters at most: put the rest in your handoff file`);
            const request = { mode: fresh ? 'fresh' : 'resume', at: new Date(now()).toISOString(), ...(left ? { note: left } : {}), ...(file ? { handoff: file } : {}) };
            mkdirSync(dir, { recursive: true });
            const tmp = join(dir, `${RESTART}.${process.pid}.new`);
            writeFileSync(tmp, `${JSON.stringify(request)}\n`);
            renameSync(tmp, join(dir, RESTART));
            return fresh
                ? `Asked: once your turn ends you are restarted into a new session${file || left ? ', told first what you left it' : ''}. Your next session's first event says "Fresh session": that is how you know it worked.`
                : 'Asked: once your turn ends you are restarted; your session is taken up where it was.';
        },
        /* Posts an event for each reminder that came due and was not posted yet. */
        tick() { return tick(dir, { now: now() }).length; },
    };
}

/* REMINDERS BECOME EVENTS: once per time each is due. Written to events.jsonl, as the application posts:
   whichever side ticks, an event already there (by its id) is not posted again. */
export function tick(dir, { now = Date.now() } = {}) {
    const s = state(dir, { now });
    const have = new Set(s.events.map((e) => e.id));
    const posted = [];
    for (const p of s.plans) {
        if (p.off) continue;
        let due = null;
        if (p.cron) {
            const c = parseCron(p.cron);
            const last = s.events.filter((e) => e.plan === p.id).map((e) => Date.parse(e.due)).filter(Number.isFinite).sort((a, b) => a - b).at(-1);
            /* Since the last one posted, or since it was set: the last time it was due (one missed more than once is posted once). */
            const since = last ?? (Date.parse(p.set) || now) - 1;
            due = lastCron(c, since, now, p.tz);
        } else if (p.due <= now) due = p.due;
        if (due === null) continue;
        const id = eventIdOf(p.id, new Date(due).toISOString());
        if (have.has(id)) continue;
        const event = { id, at: new Date(now).toISOString(), from: 'docket', kind: 'reminder', text: p.text, plan: p.id, due: new Date(due).toISOString(), ...(now - due > 5 * 60_000 ? { late: true } : {}) };
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`);
        have.add(id); posted.push(event);
    }
    return posted;
}

/* ---- ONE HELP PER VERB ----
   Each verb's text is said twice, never written twice: it is the MCP tool's description, and, under its
   usage lines, what `docket VERB --help` prints (13-12: the two had drifted, and an option the parser took
   was nowhere in the help). `options`: every option the command takes for that verb, and if it wants a
   value; `also`: a line more for the command; anything else that looks like an option is refused (bin/docket.mjs), and a test checks each one
   is in its usage lines. `short`: its line in `docket --help`. */
export const VERBS = {
    list: {
        usage: ['docket'],
        short: 'what waits, oldest first, each with its id; then your reminders',
        text: 'What waits for you, oldest first, each with its id; then the reminders you set. Say what you did of each event with done or failed.',
        options: {},
    },
    done: {
        usage: ['docket done ID ["note"]', 'docket done ID --note "note"'],
        also: '--why "note" is the same as --note.',
        short: 'handled',
        text: 'Say an event is handled. The note is shown to the person: a few words, what you did.',
        options: { '--note': true, '--why': true },
    },
    failed: {
        usage: ['docket failed ID "why"', 'docket failed ID --why "why"'],
        short: 'could not be handled: say why; the person is told',
        text: 'Say an event could not be handled, and why: the person is told.',
        options: { '--why': true },
    },
    remind: {
        usage: ['docket remind --at "2026-10-23 09:00" "text"', 'docket remind --in 2h "text"', 'docket remind --cron "0 9 * * 1" "text"'],
        also: 'One of --at, --in (45m, 2h, 3d), --cron.',
        short: 'set yourself a reminder: it comes as an event when due',
        text: 'Set yourself a reminder: at a time ("2026-10-23 09:00"), in a while ("2h", "3d"), or by a cron line ("0 9 * * 1"). It comes as an event when due. Keep its text short (a title, a few words): it is shown to the person each time.',
        options: { '--at': true, '--in': true, '--cron': true },
    },
    cancel: {
        usage: ['docket cancel ID'],
        short: 'take back a reminder you set',
        text: 'Take back a reminder you set.',
        options: {},
    },
    restart: {
        usage: ['docket restart', 'docket restart --fresh [--handoff FILE] [--note "text"]'],
        also: '--fresh: a new session, the last one not taken up. --handoff, --note (200 characters): what you leave the next one (with --fresh).',
        short: 'be restarted once your turn ends (--fresh: a new session)',
        text: 'Ask to be restarted once your turn ends: to take up new tools, or anything stuck; your session is taken up where it was. With fresh: a NEW session (the old one is not taken up, its log can then be cleaned). Before a fresh start, save in your memory what you need and write a handoff (what you were doing, open threads, files to read first): its path (handoff) and a short note are given to your next session first, in its docket. It worked when your next session\'s first event says "Fresh session". Finish what runs first.',
        options: { '--fresh': false, '--handoff': true, '--note': true },
    },
    tick: {
        usage: ['docket tick'],
        short: 'post the reminders due (for a machine with no application)',
        text: 'Post an event for each reminder that came due. For a machine with no application, from its own cron.',
        options: {},
    },
};
/* What docket can do, in three lines: said once by the first "docket" (bin/docket.mjs). */
export const DIGEST = `About docket: events wait here until you say docket done ID, or docket failed ID --why "why".
Reminders: docket remind --at "2026-10-23 09:00" (or --in 2h, --cron "0 9 * * 1") "what for"; docket cancel ID.
Each verb has its own help: docket VERB --help. (Said once.)`;

/* ---- MCP ---- */
const ID = { type: 'string', description: 'the id, or its first 8 characters' };
export const TOOLS = [
    { name: 'list', description: VERBS.list.text, inputSchema: { type: 'object', properties: {} } },
    { name: 'done', description: VERBS.done.text, inputSchema: { type: 'object', properties: { id: ID, note: { type: 'string' }, why: { type: 'string', description: 'the same as note' } }, required: ['id'] } },
    { name: 'failed', description: VERBS.failed.text, inputSchema: { type: 'object', properties: { id: ID, why: { type: 'string' } }, required: ['id', 'why'] } },
    { name: 'remind', description: VERBS.remind.text, inputSchema: { type: 'object', properties: { at: { type: 'string' }, in: { type: 'string' }, cron: { type: 'string' }, text: { type: 'string' } }, required: ['text'] } },
    { name: 'cancel', description: VERBS.cancel.text, inputSchema: { type: 'object', properties: { id: ID }, required: ['id'] } },
    { name: 'restart', description: VERBS.restart.text, inputSchema: { type: 'object', properties: { fresh: { type: 'boolean', description: 'a new session' }, handoff: { type: 'string', description: 'the file your next session reads first (absolute path)' }, note: { type: 'string', description: 'a short note for your next session (200 characters at most)' } } } },
];
export function serve(dir, { input = process.stdin, output = process.stdout, env = process.env } = {}) {
    const v = verbs(dir, { env });
    const reply = (id, result, error) => output.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })}\n`);
    const rl = createInterface({ input });
    rl.on('line', (line) => {
        const m = parsed(line);
        if (!m || m.id === undefined) return;
        if (m.method === 'initialize') return reply(m.id, { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'docket', version: VERSION } });
        if (m.method === 'tools/list') return reply(m.id, { tools: TOOLS });
        if (m.method === 'tools/call') {
            const { name, arguments: a = {} } = m.params ?? {};
            try {
                const text = name === 'list' ? v.list() : name === 'done' ? v.done(a.id, a.note ?? a.why) : name === 'failed' ? v.failed(a.id, a.why)
                    : name === 'remind' ? v.remind({ at: a.at, in: a.in, cron: a.cron, text: a.text }) : name === 'cancel' ? v.cancel(a.id) : name === 'restart' ? v.restart({ fresh: a.fresh === true, handoff: a.handoff, note: a.note }) : null;
                if (text === null) return reply(m.id, undefined, { code: -32601, message: `no tool ${name}` });
                return reply(m.id, { content: [{ type: 'text', text }] });
            } catch (error) { return reply(m.id, { content: [{ type: 'text', text: `Not done: ${error.message}.` }], isError: true }); }
        }
        if (m.method === 'ping') return reply(m.id, {});
        return reply(m.id, undefined, { code: -32601, message: `no method ${m.method}` });
    });
    return rl;
}

const HERE = fileURLToPath(import.meta.url);
const main = (() => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(HERE); } catch { return false; } })();
if (main) {
    const at = process.argv.indexOf('--dir');
    const dir = findFolder({ dir: at >= 0 ? process.argv[at + 1] : undefined });
    if (!dir) { process.stderr.write(`No ${FOLDER} folder: give --dir FOLDER.\n`); process.exit(2); }
    /* Under a relay (02-11): a new version installed is taken up between two requests, the session never
       restarted. --child: the server itself, as the relay starts it. */
    if (process.argv.includes('--child') || process.env.DOCKET_NO_RELAY === '1' || process.env.MCP_RELAYED === '1') serve(dir);
    else void import('./relay.mjs').then(({ relay }) => relay({ args: [HERE, ...process.argv.slice(2), '--child'], packageJson: join(dirname(HERE), '..', 'package.json') })).catch(() => serve(dir));
}
