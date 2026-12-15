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
    // the signed-in caller, or null
    authenticate: (req: Request) => Promise<boolean>;
    claim: (limit: number) => Promise<Claimed[]>;
    unclaim: (ids: number[]) => Promise<void>;
    dryRun: boolean;
    openTransport: () => Promise<{
        send: (to: string, subject: string, text: string) => Promise<void>;
        close: () => void;
    }>;
    log: (
        metadata: { emails: number; notifications: number; dry_run: boolean },
    ) => void;
};

const BATCH = 200;
const ROUNDS = 5;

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
    return async (req: Request): Promise<Response> => {
        if (req.method === 'OPTIONS') return new Response('ok', { headers });
        if (req.method !== 'POST') return json(405, { error: 'POST only' });
        if (!(await deps.authenticate(req))) {
            return json(401, { error: 'Authentication required' });
        }
        let emails = 0;
        let notifications = 0;
        let transport:
            | Awaited<ReturnType<Dependencies['openTransport']>>
            | null = null;
        try {
            for (let round = 0; round < ROUNDS; round++) {
                const rows = await deps.claim(BATCH);
                if (!rows.length) break;
                notifications += rows.length;
                const messages = buildMessages(rows);
                if (deps.dryRun) {
                    emails += messages.length;
                    // nothing was sent, so the next real run sends them
                    await deps.unclaim(rows.map((row) => row.id));
                    break;
                }
                transport ??= await deps.openTransport();
                const failed: number[] = [];
                for (const message of messages) {
                    try {
                        await transport.send(
                            message.to,
                            message.subject,
                            message.text,
                        );
                        emails++;
                    } catch {
                        failed.push(...message.ids);
                    }
                }
                if (failed.length) {
                    await deps.unclaim(failed);
                    break;
                }
                if (rows.length < BATCH) break;
            }
        } catch {
            return json(500, { error: 'Sending failed', sent: emails });
        } finally {
            transport?.close();
        }
        if (deps.dryRun) deps.log({ emails, notifications, dry_run: true });
        return json(200, {
            sent: deps.dryRun ? 0 : emails,
            dry_run: deps.dryRun,
        });
    };
}
