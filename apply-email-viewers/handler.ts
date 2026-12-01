export const FOOTER =
    "You're receiving this because you viewed this SU application on Epsilon. This does not mean you applied.";
export type ErrorCode =
    | 'not_found'
    | 'forbidden'
    | 'open'
    | 'invalid'
    | 'not_hybrid'
    | 'too_few'
    | 'cooldown'
    | 'duplicate'
    | 'failed';
// unauthenticated is reported to the client as forbidden with HTTP 401
export type LookupCode =
    | Exclude<ErrorCode, 'invalid' | 'failed'>
    | 'unauthenticated';
export type Dependencies = {
    // claim_application_email with the caller's JWT: checks, logs, returns recipients
    claim: (
        token: string,
        applicationId: number,
        subject: string,
        bodySha256: string,
        dryRun: boolean,
    ) => Promise<{ emails: string[] } | { code: LookupCode }>;
    dryRun: boolean;
    // opened on the first real batch and closed after the request
    openTransport: () => Promise<{
        sendBatch: (
            bcc: string[],
            subject: string,
            text: string,
        ) => Promise<void>;
        close: () => void;
    }>;
    log: (
        metadata: {
            application_id: number;
            recipients: number;
            batches: number;
            dry_run: true;
        },
    ) => void;
};

const LOOKUP_ERRORS: Record<
    LookupCode,
    { status: number; code: ErrorCode; error: string }
> = {
    unauthenticated: {
        status: 401,
        code: 'forbidden',
        error: 'Authentication required',
    },
    forbidden: {
        status: 403,
        code: 'forbidden',
        error: 'Application admin required',
    },
    not_found: {
        status: 404,
        code: 'not_found',
        error: 'Application not found',
    },
    not_hybrid: {
        status: 400,
        code: 'not_hybrid',
        error: 'Hybrid application required',
    },
    // polling while open would show when each viewer joined
    open: {
        status: 409,
        code: 'open',
        error: 'Viewer emails are available after the application closes',
    },
    too_few: {
        status: 409,
        code: 'too_few',
        error:
            'Fewer than 5 people viewed this application, so their emails stay hidden',
    },
    cooldown: {
        status: 429,
        code: 'cooldown',
        error:
            'Viewers were emailed less than 10 minutes ago. Try again later.',
    },
    duplicate: {
        status: 409,
        code: 'duplicate',
        error: 'This exact email was already sent to viewers',
    },
};

const sha256 = async (text: string) =>
    [
        ...new Uint8Array(
            await crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(text),
            ),
        ),
    ].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// Maps a PostgREST error from claim_application_email; unknown errors throw.
export function classifyRpcError(
    error: { message?: string; code?: string; status?: number },
): LookupCode {
    const message = error.message ?? '';
    if (message.includes('application admin required')) return 'forbidden';
    if (message.includes('application not found')) return 'not_found';
    if (message.includes('hybrid application required')) return 'not_hybrid';
    if (message.includes('after the application closes')) return 'open';
    if (message.includes('fewer than 5 people viewed')) return 'too_few';
    if (message.includes('less than 10 minutes ago')) return 'cooldown';
    if (message.includes('this exact email was already sent')) {
        return 'duplicate';
    }
    if (
        error.code === '42501' || error.code?.startsWith('PGRST3') ||
        error.status === 401
    ) {
        return 'unauthenticated';
    }
    throw new Error('Viewer lookup failed');
}

export function createHandler(
    deps: Dependencies,
    cors: Record<string, string>,
) {
    const respond = (status: number, body: object) =>
        new Response(JSON.stringify(body), {
            status,
            headers: { ...cors, 'Content-Type': 'application/json' },
        });
    return async (request: Request): Promise<Response> => {
        let transport:
            | Awaited<ReturnType<Dependencies['openTransport']>>
            | null = null;
        if (request.method === 'OPTIONS') {
            return new Response('ok', { headers: cors });
        }
        if (request.method !== 'POST') {
            return respond(405, {
                error: 'Method not allowed',
                code: 'invalid',
            });
        }
        const token = request.headers.get('Authorization')?.match(
            /^Bearer\s+(\S+)$/i,
        )?.[1];
        if (!token) {
            return respond(401, {
                error: 'Authentication required',
                code: 'forbidden',
            });
        }
        try {
            let body: unknown;
            try {
                body = await request.json();
            } catch {
                return respond(400, { error: 'Invalid JSON', code: 'invalid' });
            }
            if (!body || typeof body !== 'object') {
                return respond(400, {
                    error: 'Invalid request',
                    code: 'invalid',
                });
            }
            const {
                application_id,
                subject,
                body: message,
                dry_run: requestedDryRun,
            } = body as Record<
                string,
                unknown
            >;
            if (
                !Number.isSafeInteger(application_id) ||
                Number(application_id) <= 0 || typeof subject !== 'string' ||
                !subject.trim() || subject.length > 200 ||
                /[\r\n]/.test(subject) || typeof message !== 'string' ||
                !message.trim() || message.length > 20000
            ) {
                return respond(400, {
                    error: 'Application, subject and message are required',
                    code: 'invalid',
                });
            }
            const applicationId = Number(application_id);
            const dryRun = deps.dryRun || requestedDryRun === true;
            const text = message.trim();
            // Authorizes, refuses repeats, logs the send and marks viewers_read_at.
            const lookup = await deps.claim(
                token,
                applicationId,
                subject.trim(),
                await sha256(text),
                dryRun,
            );
            if ('code' in lookup) {
                const { status, ...error } = LOOKUP_ERRORS[lookup.code];
                return respond(status, error);
            }
            const emails = [
                ...new Set(
                    lookup.emails.map((email) => email.trim()).filter(
                        Boolean,
                    ),
                ),
            ];
            const batches: string[][] = [];
            for (let start = 0; start < emails.length; start += 50) {
                batches.push(emails.slice(start, start + 50));
            }
            if (dryRun) {
                // Never log addresses, subject, body, token, or raw errors.
                deps.log({
                    application_id: applicationId,
                    recipients: emails.length,
                    batches: batches.length,
                    dry_run: true,
                });
                return respond(200, {
                    sent: 0,
                    recipients: emails.length,
                    batches: batches.length,
                    dry_run: true,
                });
            }
            let sent = 0;
            for (const [index, bcc] of batches.entries()) {
                try {
                    transport ??= await deps.openTransport();
                    await transport.sendBatch(
                        bcc,
                        subject.trim(),
                        `${text}\n\n${FOOTER}`,
                    );
                } catch {
                    // Only confirmed batches count; the failed SMTP transaction may
                    // have an uncertain delivery outcome. Never expose recipients.
                    return respond(502, {
                        sent,
                        failed_batch: index + 1,
                        error:
                            'Viewer email delivery stopped. Check delivery before retrying.',
                        code: 'failed',
                        dry_run: false,
                    });
                }
                sent += bcc.length;
            }
            return respond(200, { sent, dry_run: false });
        } catch {
            return respond(500, {
                error: 'Unable to process viewer email',
                code: 'failed',
            });
        } finally {
            transport?.close();
        }
    };
}
