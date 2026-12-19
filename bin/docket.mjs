#!/usr/bin/env node
/* THE COMMAND: Docket's verbs for any worker that can run a command. It writes
 * the same files as the MCP server (server/docket.mjs).
 *
 *   docket | done | failed | remind | cancel | restart | tick | --help | --version
 *   docket VERB --help: that verb's help, the same text as its MCP tool (server/docket.mjs, VERBS)
 */
import { readFileSync, realpathSync, openSync, closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { verbs, findFolder, FOLDER, VERSION, VERBS, DIGEST } from '../server/docket.mjs';

/* A usage line, then what it does: on one line when it fits, else below it. */
const line = (usage, what) => (usage.length < 37 ? `  ${usage.padEnd(37)}${what}` : `  ${usage}\n  ${''.padEnd(37)}${what}`);
export const HELP = `docket: the events an application posted for you, and what you did of each.

${Object.values(VERBS).map((v) => [...v.usage.slice(0, -1).map((u) => `  ${u}`), line(v.usage.at(-1), v.short)].join('\n')).join('\n')}

Each verb has its own help: docket VERB --help (it never acts). docket --version: which docket.
ID: whole, or its first 8 characters. Times are in $DOCKET_TZ, else the machine's time zone.
An event waits until you say done or failed: one never acknowledged is given to you again.
Keep reminder texts and done notes short (a few words): the person sees them.
An option docket does not know is refused. A text that starts with "-": put -- before it.
The folder used is --dir FOLDER, else $DOCKET_DIR, else the nearest ${FOLDER} folder from here up.
docket ${VERSION}`;

/* One verb's help: its usage lines, then the same text its MCP tool gives. */
export const helpOf = (verb) => `${VERBS[verb].usage.join('\n')}\n${VERBS[verb].also ? `${VERBS[verb].also}\n` : ''}\n${VERBS[verb].text}\n${['done', 'failed', 'cancel'].includes(verb) ? 'ID: whole, or its first 8 characters.\n' : ''}`;
const usage = (verb) => `Usage: ${VERBS[verb].usage.join(', or ')}. More: docket ${verb} --help.`;

/* THE DIGEST, ONCE A SESSION: the first plain "docket" since the machine started says what docket can do.
   The mark is a file in the temporary folder, by the docket folder and the boot (so a restart says it again);
   never in the docket folder, whose files are the protocol's. Only the one that makes the mark says it. */
export function firstOfSession(folder) {
    let boot = '';
    try { boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* none: by the folder alone */ }
    const mark = join(tmpdir(), `docket-said-${createHash('sha256').update(`${folder}\n${boot}`).digest('hex').slice(0, 16)}`);
    try { closeSync(openSync(mark, 'wx')); return true; } catch { return false; }
}

/* THE WORDS OF A COMMAND LINE: options by name (only those the verb takes, each once; --name=value also),
   the rest in order. Anything else that looks like an option is refused: until 0.1.3, "docket done ID --note x"
   kept "--note x" as the note. After --, all is text. */
const OPTION = /^--?[A-Za-z][A-Za-z0-9-]*(=|$)/;
const near = (a, b) => { const d = Array.from({ length: b.length + 1 }, (_, j) => j); for (let i = 1; i <= a.length; i++) { let prev = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const keep = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = keep; } } return d[b.length]; };
function words(verb, rest) {
    const known = VERBS[verb].options;
    const opts = {}, plain = [];
    for (let i = 0; i < rest.length; i++) {
        const w = rest[i];
        if (w === '--') { plain.push(...rest.slice(i + 1)); break; }
        if (!OPTION.test(w)) { plain.push(w); continue; }
        const [name, inline] = w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined];
        if (!Object.hasOwn(known, name)) {
            const guess = Object.keys(known).find((k) => near(name, k) <= 2);
            const knows = Object.keys(known).length ? `it knows ${Object.keys(known).join(', ')}` : 'it takes no option';
            throw new Error(`${verb === 'list' ? 'docket alone' : `docket ${verb}`} does not know ${name}${guess ? `; did you mean ${guess}?` : ` (${knows})`}`);
        }
        if (Object.hasOwn(opts, name)) throw new Error(`${name} is given twice`);
        /* A switch (--fresh) takes no value. */
        if (known[name] === false) { if (inline !== undefined) throw new Error(`${name} takes no value`); opts[name] = true; continue; }
        const value = inline ?? rest[++i];
        if (value === undefined) throw new Error(`${name} needs a value`);
        opts[name] = value;
    }
    return { opts, plain };
}
const refused = (verb, message) => ({ code: 64, out: '', err: `${message}${message.endsWith('?') ? '' : '.'} ${usage(verb)}\n` });

/* Runs one command line. Resolves with { code, out, err }: nothing is printed here. `digest`: say what docket
   can do after a plain "docket" (the command does, once a session: firstOfSession). */
export function run(argv, { env = process.env, cwd = process.cwd(), now, digest = () => false } = {}) {
    const args = [...argv];
    let dir;
    const at = args.indexOf('--dir');
    if (at >= 0 && (args.indexOf('--') < 0 || at < args.indexOf('--'))) { dir = args[at + 1]; if (!dir) return { code: 64, out: '', err: '--dir needs a folder.\n' }; args.splice(at, 2); }
    const [first = 'list', ...rest] = args;
    /* HELP NEVER ACTS: --help or -h anywhere before --, "docket help", "docket help VERB". */
    const before = rest.indexOf('--') < 0 ? rest : rest.slice(0, rest.indexOf('--'));
    const asksHelp = before.includes('--help') || before.includes('-h');
    if (first === '--help' || first === '-h' || first === 'help') {
        const of = first === 'help' ? rest[0] : undefined;
        return { code: 0, out: of && Object.hasOwn(VERBS, of) ? helpOf(of) : `${HELP}\n`, err: '' };
    }
    if (first === '--version') return { code: 0, out: `${VERSION}\n`, err: '' };
    if (!Object.hasOwn(VERBS, first)) return { code: 64, out: '', err: `Unknown: ${first}. Run "docket --help".\n` };
    const verb = first;
    if (asksHelp) return { code: 0, out: helpOf(verb), err: '' };
    let opts, plain;
    try { ({ opts, plain } = words(verb, rest)); } catch (error) { return refused(verb, error.message); }
    const text = plain.slice(1).join(' ');
    if (verb === 'list' && plain.length) return { code: 64, out: '', err: 'docket alone lists; it takes nothing else.\n' };
    if (verb === 'restart' && plain.length) return refused(verb, `docket restart takes no words, not "${plain.join(' ')}" (a note: --note "text")`);
    if (['cancel', 'tick'].includes(verb) && plain.length > (verb === 'cancel' ? 1 : 0)) return refused(verb, `docket ${verb} takes ${verb === 'cancel' ? 'one id' : 'nothing'}, not "${plain.slice(verb === 'cancel' ? 1 : 0).join(' ')}"`);
    if (verb === 'done' && opts['--note'] !== undefined && opts['--why'] !== undefined) return refused(verb, '--note and --why are the same: give one');
    if (['done', 'failed'].includes(verb) && text && (opts['--note'] ?? opts['--why']) !== undefined) return refused(verb, `give the ${verb === 'done' ? 'note' : 'why'} once: as words, or as ${verb === 'done' ? '--note' : '--why'}`);
    const folder = findFolder({ dir, env, from: cwd });
    if (!folder) return { code: 2, out: '', err: `No ${FOLDER} folder here or above. Run it from your work folder, or give --dir FOLDER.\n` };
    const v = verbs(folder, { env, cwd, ...(now ? { now } : {}) });
    try {
        let said;
        if (verb === 'list') { said = v.list(); if (digest(folder)) said += `\n\n${DIGEST}`; }
        else if (verb === 'done') said = v.done(plain[0], opts['--note'] ?? opts['--why'] ?? text);
        else if (verb === 'failed') said = v.failed(plain[0], opts['--why'] ?? text);
        else if (verb === 'remind') said = v.remind({ at: opts['--at'], in: opts['--in'], cron: opts['--cron'], text: plain.join(' ') });
        else if (verb === 'cancel') said = v.cancel(plain[0]);
        else if (verb === 'restart') said = v.restart({ fresh: opts['--fresh'] === true, handoff: opts['--handoff'], note: opts['--note'] });
        else { const n = v.tick(); said = n === 0 ? 'Nothing came due.' : `${n} reminder${n === 1 ? '' : 's'} came due.`; }
        return { code: 0, out: `${said}\n`, err: '' };
    } catch (error) {
        return { code: 1, out: '', err: `Not done: ${error.message}. ${usage(verb)}\n` };
    }
}

const main = (() => { try { return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (main) {
    const r = run(process.argv.slice(2), { digest: firstOfSession });
    if (r.out) process.stdout.write(r.out);
    if (r.err) process.stderr.write(r.err);
    process.exitCode = r.code;
}
