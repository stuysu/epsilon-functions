import corsHeaders from '../_shared/cors.ts';
import { getCaller } from '../_shared/auth.ts';
import supabaseAdmin from '../_shared/supabaseAdmin.ts';
import { Claimed, createHandler } from './handler.ts';
import { shouldDryRun } from './mode.ts';

// Only APPLY_EMAIL_MODE=send sends; anything else is a dry run.
const dryRun = shouldDryRun(Deno.env.get('APPLY_EMAIL_MODE'));

Deno.serve(createHandler({
    dryRun,
    // any signed-in user can flush the queue; it only sends what is waiting
    async authenticate(req) {
        return !((await getCaller(req)) instanceof Response);
    },
    async claim(limit) {
        const { data, error } = await supabaseAdmin.rpc(
            'claim_application_notifications',
            { p_limit: limit },
        );
        if (error) throw new Error('claim failed');
        return (data ?? []) as Claimed[];
    },
    async unclaim(ids) {
        await supabaseAdmin.rpc('unclaim_application_notifications', {
            p_ids: ids,
        });
    },
    async openTransport() {
        const { pooledTransport } = await import(
            '../_shared/emailTransport.ts'
        );
        const pool = pooledTransport();
        const from = Deno.env.get('NODEMAILER_FROM')!;
        return {
            send: (to, subject, text) =>
                new Promise<void>((resolve, reject) =>
                    pool.sendMail({ from, to, subject, text }, (
                        error: Error | null,
                    ) => error
                        ? reject(new Error('Email delivery failed'))
                        : resolve())
                ),
            close: () => pool.close(),
        };
    },
    log(metadata) {
        console.info('[apply-notify] dry run', metadata);
    },
}, { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS' }));
