import { deepStrictEqual as assertEquals, ok } from 'node:assert/strict';

const assertStringIncludes = (actual: string, expected: string) =>
    ok(actual.includes(expected), `expected text to include ${expected}`);
import {
    buildMessages,
    Claimed,
    createHandler,
    Dependencies,
} from './handler.ts';

const row = (
    id: number,
    email: string,
    kind: Claimed['kind'],
    slug = 'team',
): Claimed => ({
    id,
    email,
    first_name: 'Sam',
    kind,
    title: slug === 'team' ? 'Example Team' : 'Other Team',
    slug,
});

Deno.test('one email per person, result wins over update', () => {
    const messages = buildMessages([
        row(1, 'a@example.invalid', 'update'),
        row(2, 'a@example.invalid', 'result'),
        row(3, 'b@example.invalid', 'update', 'other'),
    ]);
    assertEquals(messages.length, 2);
    assertEquals(messages[0].subject, 'Your result is ready: Example Team');
    assertEquals(messages[0].ids, [1, 2]);
    assertStringIncludes(
        messages[1].text,
        'https://epsilon.stuysu.org/apply/other',
    );
});

Deno.test('several applications get one combined subject', () => {
    const [message] = buildMessages([
        row(1, 'a@example.invalid', 'update'),
        row(2, 'a@example.invalid', 'update', 'other'),
    ]);
    assertEquals(message.subject, 'Updates on your SU applications');
});

const deps = (
    overrides: Partial<Dependencies>,
    queue: Claimed[][],
): Dependencies & { sent: string[]; unclaimed: number[] } => {
    const sent: string[] = [];
    const unclaimed: number[] = [];
    return {
        sent,
        unclaimed,
        dryRun: false,
        authenticate: () => Promise.resolve(true),
        claim: () => Promise.resolve(queue[0] ?? []),
        finish: (_, sentIds) => {
            for (const { id } of queue.shift() ?? []) {
                if (!sentIds.includes(id)) unclaimed.push(id);
            }
            return Promise.resolve();
        },
        openTransport: () =>
            Promise.resolve({
                send: (to: string) => {
                    sent.push(to);
                    return Promise.resolve();
                },
                close: () => {},
            }),
        log: () => {},
        ...overrides,
    };
};
const post = () => new Request('http://x', { method: 'POST' });

Deno.test('sends each claimed email', async () => {
    const d = deps({}, [[row(1, 'a@example.invalid', 'update')]]);
    const response = await createHandler(d, {})(post());
    assertEquals((await response.json()).sent, 1);
    assertEquals(d.sent, ['a@example.invalid']);
});

Deno.test('dry run sends nothing and puts the emails back', async () => {
    const d = deps({ dryRun: true }, [[row(1, 'a@example.invalid', 'update')]]);
    await createHandler(d, {})(post());
    assertEquals(d.sent, []);
    assertEquals(d.unclaimed, [1]);
});

Deno.test('a failed email goes back in the queue', async () => {
    const d = deps({
        openTransport: () =>
            Promise.resolve({
                send: () => Promise.reject(new Error('x')),
                close: () => {},
            }),
    }, [[row(4, 'a@example.invalid', 'result')]]);
    await createHandler(d, {})(post());
    assertEquals(d.unclaimed, [4]);
});

Deno.test('signed-out callers are refused', async () => {
    const d = deps({ authenticate: () => Promise.resolve(false) }, []);
    assertEquals((await createHandler(d, {})(post())).status, 401);
});
