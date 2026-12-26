import corsHeaders from '../_shared/cors.ts';
import { getCaller } from '../_shared/auth.ts';
import supabaseAdmin from '../_shared/supabaseAdmin.ts';
import { Claimed, createHandler } from './handler.ts';
import { shouldDryRun } from './mode.ts';

// Only APPLY_EMAIL_MODE=send sends; anything else is a dry run.
const dryRun = shouldDryRun(Deno.env.get('APPLY_EMAIL_MODE'));

Deno.serve(createHandler({
    dryRun,
    async isWorker(req) {
        const secret = req.headers.get('x-apply-worker');
        if (!secret) return false;
        const { data, error } = await supabaseAdmin.rpc(
            'is_application_email_worker',
            { p_secret: secret },
        );
        return !error && data === true;
    },
    // any signed-in user can flush the queue; it only sends what is waiting
    async authenticate(req) {
        return !((await getCaller(req)) instanceof Response);
    },
    async claim(claim, limit, after) {
        const { data, error } = await supabaseAdmin.rpc(
            'claim_application_notifications',
            { p_claim: claim, p_limit: limit, p_after: after },
        );
        if (error) throw new Error('claim failed');
        return (data ?? []) as Claimed[];
    },
    async finish(claim, sent) {
        const { error } = await supabaseAdmin.rpc(
            'finish_application_notifications',
            {
                p_claim: claim,
                p_sent: sent,
            },
        );
        if (error) throw new Error('finish failed');
    },
    async openTransport() {
        const { pooledTransport } = await import(
            '../_shared/emailTransport.ts'
        );
        const pool = pooledTransport();
        const from = Deno.env.get('NODEMAILER_FROM')!;
        return {
            send: async (to, subject, text) => {
                const info = await pool.sendMail({ from, to, subject, text });
                if (info.rejected?.length) {
                    throw new Error('Email delivery failed');
                }
            },
            close: () => pool.close(),
        };
    },
    log(metadata) {
        console.info('[apply-notify] dry run', metadata);
    },
}, { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS' }));
