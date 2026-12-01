import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import {
    classifyRpcError,
    createHandler,
    Dependencies,
    FOOTER,
} from './handler.ts';
function fixture(overrides: Partial<Dependencies> = {}) {
    const sent: { bcc: string[]; subject: string; text: string }[] = [];
    const logs: object[] = [];
    const lookups: {
        token: string;
        applicationId: number;
        subject: string;
        bodySha256: string;
        dryRun: boolean;
    }[] = [];
    const transports = { opened: 0, closed: 0 };
    const deps: Dependencies = {
        claim: (token, applicationId, subject, bodySha256, dryRun) => {
            lookups.push({ token, applicationId, subject, bodySha256, dryRun });
            return Promise.resolve({ emails: ['one@example.invalid'] });
        },
        dryRun: true,
        openTransport: () => {
            transports.opened++;
            return Promise.resolve({
                sendBatch: (bcc: string[], subject: string, text: string) => {
                    sent.push({ bcc, subject, text });
                    return Promise.resolve();
                },
                close: () => {
                    transports.closed++;
                },
            });
        },
        log: (metadata) => {
            logs.push(metadata);
        },
        ...overrides,
    };
    const handler = createHandler(deps, { 'Access-Control-Allow-Origin': '*' });
    const request = (
        body: object = {
            application_id: 1,
            subject: 'Update',
            body: 'Please check your application.',
        },
        authorization = 'Bearer test-token',
    ) => new Request('http://local/apply-email-viewers', {
        method: 'POST',
        headers: {
            Authorization: authorization,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
    });
    return { handler, request, sent, logs, lookups, transports };
}
Deno.test('dry-run logs only counts and never sends', async () => {
    const f = fixture();
    const response = await f.handler(f.request());
    equal(response.status, 200);
    deepEqual(await response.json(), {
        sent: 0,
        recipients: 1,
        batches: 1,
        dry_run: true,
    });
    equal(f.sent.length, 0);
    ok(!JSON.stringify(f.logs).includes('example.invalid'));
    ok(!JSON.stringify(f.logs).includes('test-token'));
    equal(f.lookups[0].dryRun, true);
    equal(f.transports.opened, 0);
});
Deno.test('claims with the caller token, trimmed subject and a body hash', async () => {
    const f = fixture();
    await f.handler(f.request({
        application_id: 7,
        subject: ' Update ',
        body: ' Message ',
    }));
    deepEqual(f.lookups, [{
        token: 'test-token',
        applicationId: 7,
        subject: 'Update',
        // sha256("Message")
        bodySha256:
            '2f77668a9dfbf8d5848b9eeb4a7145ca94c6ed9236e4a773f6dcafa5132b2f91',
        dryRun: true,
    }]);
});
Deno.test('a missing token is 401 without a lookup', async () => {
    const f = fixture();
    const response = await f.handler(f.request({}, ''));
    equal(response.status, 401);
    deepEqual(await response.json(), {
        error: 'Authentication required',
        code: 'forbidden',
    });
    equal(f.lookups.length, 0);
});
Deno.test('lookup failures map to status and code', async () => {
    const cases = [
        ['unauthenticated', 401, 'forbidden'],
        ['forbidden', 403, 'forbidden'],
        ['not_found', 404, 'not_found'],
        ['not_hybrid', 400, 'not_hybrid'],
        ['open', 409, 'open'],
        ['too_few', 409, 'too_few'],
        ['cooldown', 429, 'cooldown'],
        ['duplicate', 409, 'duplicate'],
    ] as const;
    for (const [lookup, status, code] of cases) {
        const f = fixture({
            dryRun: false,
            claim: () => Promise.resolve({ code: lookup }),
        });
        const response = await f.handler(f.request());
        equal(response.status, status);
        const body = await response.json();
        equal(body.code, code);
        ok(body.error);
        equal(f.sent.length, 0);
        equal(f.transports.opened, 0);
    }
});
Deno.test('database errors are classified by message', () => {
    equal(
        classifyRpcError({ message: 'application admin required' }),
        'forbidden',
    );
    equal(classifyRpcError({ message: 'application not found' }), 'not_found');
    equal(
        classifyRpcError({ message: 'hybrid application required' }),
        'not_hybrid',
    );
    equal(
        classifyRpcError({
            message: 'viewer emails are available after the application closes',
        }),
        'open',
    );
    equal(
        classifyRpcError({
            message:
                'fewer than 5 people viewed this application, so their emails stay hidden',
        }),
        'too_few',
    );
    equal(
        classifyRpcError({
            message: 'viewers were emailed less than 10 minutes ago',
        }),
        'cooldown',
    );
    equal(
        classifyRpcError({ message: 'this exact email was already sent' }),
        'duplicate',
    );
    equal(
        classifyRpcError({ message: 'JWT expired', code: 'PGRST301' }),
        'unauthenticated',
    );
    equal(
        classifyRpcError({ message: 'permission denied', code: '42501' }),
        'unauthenticated',
    );
    throws(() => classifyRpcError({ message: 'connection reset' }));
});
Deno.test('validates input before reading viewers and returns CORS on errors', async () => {
    const f = fixture();
    for (
        const body of [{}, {
            application_id: 1,
            subject: 'Header\r\ninjection',
            body: 'message',
        }, { application_id: -1, subject: 'a', body: 'b' }]
    ) {
        const response = await f.handler(f.request(body));
        equal(response.status, 400);
        equal((await response.json()).code, 'invalid');
        equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    }
    equal(f.lookups.length, 0, 'invalid requests never mark viewers read');
});
Deno.test('other methods are refused with a code', async () => {
    const f = fixture();
    const response = await f.handler(
        new Request('http://local', { method: 'GET' }),
    );
    equal(response.status, 405);
    equal((await response.json()).code, 'invalid');
});
Deno.test('sends only BCC batches of 50 with the fixed footer when explicitly enabled', async () => {
    const emails = Array.from(
        { length: 101 },
        (_, n) => `fixture${n}@example.invalid`,
    );
    const f = fixture({
        dryRun: false,
        claim: () => Promise.resolve({ emails: [...emails, emails[0]] }),
    });
    const response = await f.handler(f.request());
    equal((await response.json()).sent, 101);
    deepEqual(f.sent.map((batch) => batch.bcc.length), [50, 50, 1]);
    ok(f.sent.every((batch) => batch.text.endsWith(FOOTER)));
    equal(f.logs.length, 0);
    deepEqual(f.transports, { opened: 1, closed: 1 });
});
Deno.test('handles preflight and suppresses private exception details', async () => {
    const f = fixture({
        claim: () => Promise.reject(new Error('private@example.invalid')),
    });
    equal(
        (await f.handler(new Request('http://local', { method: 'OPTIONS' })))
            .status,
        200,
    );
    const response = await f.handler(f.request());
    equal(response.status, 500);
    const text = await response.text();
    ok(!text.includes('private@'));
    equal(JSON.parse(text).code, 'failed');
});

Deno.test('only APPLY_EMAIL_MODE=send enables sending', async () => {
    const { shouldDryRun } = await import('./mode.ts');
    equal(shouldDryRun(undefined), true);
    equal(shouldDryRun(''), true);
    equal(shouldDryRun('dry-run'), true);
    equal(shouldDryRun('SEND'), true);
    equal(shouldDryRun('send'), false);
});

Deno.test('an explicit client dry-run request can never send even on an enabled host', async () => {
    const f = fixture({ dryRun: false });
    const response = await f.handler(
        f.request({
            application_id: 1,
            subject: 'Update',
            body: 'Message',
            dry_run: true,
        }),
    );
    equal(response.status, 200);
    equal((await response.json()).dry_run, true);
    equal(f.sent.length, 0);
    equal(f.lookups[0].dryRun, true);
});

Deno.test('partial failure reports confirmed deliveries and stops before later batches', async () => {
    const emails = Array.from(
        { length: 201 },
        (_, n) => `fixture${n}@example.invalid`,
    );
    let calls = 0;
    let closed = 0;
    const f = fixture({
        dryRun: false,
        claim: () => Promise.resolve({ emails }),
        openTransport: () =>
            Promise.resolve({
                sendBatch: () => {
                    calls++;
                    return calls === 3
                        ? Promise.reject(
                            new Error('private@example.invalid failed'),
                        )
                        : Promise.resolve();
                },
                close: () => {
                    closed++;
                },
            }),
    });
    const response = await f.handler(f.request());
    equal(response.status, 502);
    const body = await response.json();
    equal(body.sent, 100);
    equal(body.failed_batch, 3);
    equal(body.dry_run, false);
    equal(body.code, 'failed');
    equal(calls, 3);
    ok(!JSON.stringify(body).includes('@'));
    equal(f.logs.length, 0);
    equal(closed, 1);
});
