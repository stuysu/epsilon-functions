// Emails students whose linked application has news. The email names the
// application only; the update or result itself stays on Epsilon.
export const SITE = 'https://epsilon.stuysu.org';
export const FOOTER =
    "You're getting this because you applied with this account on Epsilon. Reviewers never see who you are.";

export type Claimed = {
    id: number;
    email: string;
    first_name: string;
    kind: 'update' | 'result';
    title: string;
    slug: string;
};
export type Message = {
    to: string;
    subject: string;
    text: string;
    ids: number[];
};

export type Dependencies = {
    // the database's scheduled call
    isWorker: (req: Request) => Promise<boolean>;
    // a signed-in caller
    authenticate: (req: Request) => Promise<boolean>;
    claim: (claim: string, limit: number, after: number) => Promise<Claimed[]>;
    finish: (claim: string, sent: number[]) => Promise<void>;
    dryRun: boolean;
    openTransport: () => Promise<{
        send: (to: string, subject: string, text: string) => Promise<void>;
        close: () => void;
    }>;
    log: (
        metadata: { emails: number; notifications: number; dry_run: boolean },
    ) => void;
};

const BATCH = 25;
// the router stops a function after a minute
const WORKER_BUDGET_MS = 35_000;

// one email per person, listing each application once
export function buildMessages(rows: Claimed[]): Message[] {
    const byEmail = new Map<string, Claimed[]>();
    for (const row of rows) {
        const list = byEmail.get(row.email) ?? [];
        list.push(row);
        byEmail.set(row.email, list);
    }
    return [...byEmail.entries()].map(([to, items]) => {
        const apps = new Map<string, { title: string; result: boolean }>();
        for (const item of items) {
            const app = apps.get(item.slug) ??
                { title: item.title, result: false };
            app.result ||= item.kind === 'result';
            apps.set(item.slug, app);
        }
        const lines = [...apps.entries()].map(([slug, app]) =>
            `- ${
                app.result ? 'Your result is ready' : 'You have an update'
            }: ${app.title}\n  ${SITE}/apply/${slug}`
        );
        const only = apps.size === 1 ? [...apps.values()][0] : null;
        const subject = only
            ? `${
                only.result
                    ? 'Your result is ready'
                    : 'Update on your application'
            }: ${only.title}`
            : 'Updates on your SU applications';
        const name = items[0].first_name?.trim();
        const text = [
            name ? `Hi ${name},` : 'Hi,',
            '',
            'There is news on your SU application:',
            '',
            ...lines,
            '',
            'Sign in to Epsilon to see it.',
            '',
            FOOTER,
        ].join('\n');
        return { to, subject, text, ids: items.map((item) => item.id) };
    });
}

export function createHandler(
    deps: Dependencies,
    headers: Record<string, string>,
) {
    const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
            status,
            headers: { ...headers, 'Content-Type': 'application/json' },
        });
    // claims and sends one batch; next is where the following one starts
    const sendBatch = async (after: number) => {
        const claim = crypto.randomUUID();
        const rows = await deps.claim(claim, BATCH, after);
        if (!rows.length) return { emails: 0, failed: false, next: null };
        const next = rows.length === BATCH
            ? Math.max(...rows.map((row) => row.id))
            : null;
        const messages = buildMessages(rows);
        const sent: number[] = [];
        let emails = 0;
        try {
            if (deps.dryRun) {
                deps.log({
                    emails: messages.length,
                    notifications: rows.length,
                    dry_run: true,
                });
                return { emails: 0, failed: false, next: null };
            }
            const transport = await deps.openTransport();
            try {
                await Promise.all(messages.map(async (message) => {
                    try {
                        await transport.send(
                            message.to,
                            message.subject,
                            message.text,
                        );
                        sent.push(...message.ids);
                        emails++;
                    } catch {
                        // Unconfirmed rows stay pending.
                    }
                }));
            } finally {
                transport.close();
            }
        } finally {
            await deps.finish(claim, sent);
        }
        return { emails, failed: sent.length !== rows.length, next };
    };
    return async (req: Request): Promise<Response> => {
        if (req.method === 'OPTIONS') return new Response('ok', { headers });
        if (req.method !== 'POST') return json(405, { error: 'POST only' });
        let emails = 0;
        try {
            const worker = await deps.isWorker(req);
            if (!worker && !(await deps.authenticate(req))) {
                return json(401, { error: 'Authentication required' });
            }
            const body = req.body ? await req.json().catch(() => null) : {};
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
                return json(400, { error: 'Invalid request body' });
            }
            const after = body.after ?? 0;
            if (
                !Number.isSafeInteger(after) || after < 0 || after > 2147483647
            ) return json(400, { error: 'Invalid cursor' });
            const stop = Date.now() + WORKER_BUDGET_MS;
            let batch = await sendBatch(after);
            emails = batch.emails;
            let failed = batch.failed;
            // the database's own call keeps going; the site asks batch by batch
            while (worker && batch.next !== null && Date.now() < stop) {
                batch = await sendBatch(batch.next);
                emails += batch.emails;
                failed ||= batch.failed;
            }
            const { next } = batch;
            if (failed) {
                return json(502, {
                    error: 'Some emails failed',
                    sent: emails,
                    next,
                });
            }
            return json(200, {
                sent: emails,
                dry_run: deps.dryRun,
                more: next !== null,
                next,
            });
        } catch {
            return json(500, { error: 'Sending failed', sent: emails });
        }
    };
}
