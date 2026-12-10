/**
 * Jenkins cron helpers used by 'ruckus renovate init' (prompts + validation)
 * and 'ruckus renovate automate' (Jenkinsfile trigger).
 */

export const DEFAULT_CRON = '59 23 * * *';

export const WEEKDAYS = [
    { title: 'Monday', value: 1 },
    { title: 'Tuesday', value: 2 },
    { title: 'Wednesday', value: 3 },
    { title: 'Thursday', value: 4 },
    { title: 'Friday', value: 5 },
    { title: 'Saturday', value: 6 },
    { title: 'Sunday', value: 0 }
];

const ALIASES = ['@yearly', '@annually', '@monthly', '@weekly', '@daily', '@midnight', '@hourly'];

const FIELDS = [
    { name: 'minute', min: 0, max: 59 },
    { name: 'hour', min: 0, max: 23 },
    { name: 'day-of-month', min: 1, max: 31 },
    { name: 'month', min: 1, max: 12 },
    { name: 'day-of-week', min: 0, max: 7 }
];

// One term of a field: '*', 'H', 'H(a-b)', 'n', 'a-b', each with an optional '/step'
const TERM = /^(\*|H(?:\((\d+)-(\d+)\))?|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

function fieldError(value: string, field: { name: string; min: number; max: number }): string | null {
    for (const term of value.split(',')) {
        const m = term.match(TERM);
        if (!m) return `Invalid ${field.name} field '${value}'.`;

        const [, , hFrom, hTo, from, to, step] = m;
        for (const n of [hFrom, hTo, from, to]) {
            if (n !== undefined && (Number(n) < field.min || Number(n) > field.max)) {
                return `The ${field.name} value ${n} is out of range (${field.min}-${field.max}).`;
            }
        }
        if (hFrom !== undefined && Number(hFrom) > Number(hTo)) return `Range '${term}' in the ${field.name} field is reversed.`;
        if (from !== undefined && to !== undefined && Number(from) > Number(to)) return `Range '${term}' in the ${field.name} field is reversed.`;
        if (step !== undefined && Number(step) < 1) return `The step in '${term}' must be at least 1.`;
    }
    return null;
}

/** Returns null when the Jenkins cron expression is valid, otherwise the reason it is not. */
export function cronError(expression: string): string | null {
    const cron = expression.trim();
    if (!cron) return 'Cron expression cannot be empty.';

    if (cron.startsWith('@')) {
        return ALIASES.includes(cron) ? null : `Unknown alias '${cron}'. Use one of: ${ALIASES.join(', ')}.`;
    }

    const parts = cron.split(/\s+/);
    if (parts.length !== 5) {
        return `Expected 5 fields (minute hour day-of-month month day-of-week) but got ${parts.length}.`;
    }

    for (let i = 0; i < FIELDS.length; i++) {
        const err = fieldError(parts[i] ?? '', FIELDS[i]!);
        if (err) return err;
    }

    if (parts[0] === '*') {
        return "A minute field of '*' would run Renovate every minute. Use a fixed minute or 'H'.";
    }
    return null;
}

// Approximate number of values a field matches (overlapping comma terms are counted twice; fine for a warning)
function countFieldValues(value: string, field: { min: number; max: number }): number {
    let total = 0;
    for (const term of value.split(',')) {
        const m = term.match(TERM);
        if (!m) return 1;
        const [, base, hFrom, hTo, from, to, step] = m;

        let lo = field.min;
        let hi = field.max;
        let single = false;
        if (base === '*') {
            // full range
        } else if (base?.startsWith('H')) {
            if (hFrom !== undefined) { lo = Number(hFrom); hi = Number(hTo); }
            single = step === undefined;
        } else {
            lo = Number(from);
            if (to !== undefined) hi = Number(to);
            else single = step === undefined;
        }

        if (single) total += 1;
        else if (step !== undefined) total += Math.floor((hi - lo) / Number(step)) + 1;
        else total += hi - lo + 1;
    }
    return total;
}

/** How many times per day (on the days it runs) a cron expression fires, or null when it cannot tell. */
export function runsPerDay(expression: string): number | null {
    const cron = expression.trim();
    if (cron === '@hourly') return 24;
    if (cron.startsWith('@')) return ALIASES.includes(cron) ? 1 : null;
    if (cronError(cron)) return null;

    const [minute = '', hour = ''] = cron.split(/\s+/);
    return countFieldValues(minute, FIELDS[0]!) * countFieldValues(hour, FIELDS[1]!);
}

// More often than every 6 hours. Each gated run scans and builds every candidate, so frequent runs can queue up.
export const FREQUENT_RUNS_PER_DAY = 4;

/**
 * A warning when the schedule runs more often than every 6 hours, otherwise null.
 * It is advice only: the user decides.
 */
export function cronFrequencyWarning(expression: string): string | null {
    const runs = runsPerDay(expression);
    if (runs === null || runs <= FREQUENT_RUNS_PER_DAY) return null;
    return `This schedule runs about ${runs} times a day. Each Jenkins run checks every Renovate branch ` +
        '(Trivy scan plus install, test and build), so a run can take longer than the gap between runs and builds will queue up. ' +
        'A daily schedule is recommended.';
}

/** Parses 'HH:MM' (24h). Returns null when the input is not a valid time. */
export function parseTime(input: string): { hour: number; minute: number } | null {
    const m = input.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
    return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

export function hourlyCron(minute: number): string {
    return `${minute} * * * *`;
}

export function dailyCron(hour: number, minute: number): string {
    return `${minute} ${hour} * * *`;
}

export function weeklyCron(dayOfWeek: number, hour: number, minute: number): string {
    return `${minute} ${hour} * * ${dayOfWeek}`;
}

const pad = (n: string | number) => String(n).padStart(2, '0');

/** Human-readable description for cron expressions that init's presets generate; falls back to the raw cron. */
export function describeCron(cron: string): string {
    const parts = cron.trim().split(/\s+/);
    const [min = '', hour = '', dom = '', month = '', dow = ''] = parts;
    if (parts.length === 5 && /^\d+$/.test(min)) {
        if (/^\d+$/.test(hour) && dom === '*' && month === '*') {
            if (dow === '*') return `every day at ${pad(hour)}:${pad(min)}`;
            if (/^[0-7]$/.test(dow)) {
                const day = WEEKDAYS.find(d => d.value === Number(dow) % 7);
                if (day) return `every ${day.title} at ${pad(hour)}:${pad(min)}`;
            }
        }
        if (hour === '*' && dom === '*' && month === '*' && dow === '*') return `every hour at minute ${pad(min)}`;
    }
    return `custom cron '${cron}'`;
}
