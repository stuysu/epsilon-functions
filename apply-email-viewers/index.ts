import corsHeaders from '../_shared/cors.ts';
import { classifyRpcError, createHandler } from './handler.ts';

import { shouldDryRun } from './mode.ts';

// Only APPLY_EMAIL_MODE=send sends; anything else is a dry run.
const dryRun = shouldDryRun(Deno.env.get('APPLY_EMAIL_MODE'));

// PostgREST RPC as the caller, so RLS and is_apply_admin_for decide.
async function rpc(token: string, name: string, args: object) {
    const response = await fetch(
        `${Deno.env.get('SUPABASE_URL') ?? ''}/rest/v1/rpc/${name}`,
        {
            method: 'POST',
            headers: {
                apikey: Deno.env.get('SUPABASE_ANON_KEY') ?? '',
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(args),
        },
    );
    const body = await response.json().catch(() => null);
    return response.ok ? { data: body, error: null } : {
        data: null,
        error: { ...(body ?? {}), status: response.status } as {
            message?: string;
            code?: string;
            status: number;
        },
    };
}

Deno.serve(createHandler({
    dryRun,
    async claim(token, applicationId, subject, bodySha256, isDryRun) {
        const { data, error } = await rpc(token, 'claim_application_email', {
            p_application_id: applicationId,
            p_subject: subject,
            p_body_sha256: bodySha256,
            p_dry_run: isDryRun,
        });
        if (error) return { code: classifyRpcError(error) };
        return { emails: Array.isArray(data) ? data.map(String) : [] };
    },
    async openTransport() {
        // No SMTP module is even loaded for a local or dry-run request.
        const { pooledTransport } = await import(
            '../_shared/emailTransport.ts'
        );
        const pool = pooledTransport();
        const from = Deno.env.get('NODEMAILER_FROM')!;
        return {
            sendBatch: async (bcc, subject, text) => {
                const info = await pool.sendMail({
                    from,
                    to: from,
                    bcc,
                    subject,
                    text,
                });
                if (info.rejected?.length) {
                    throw new Error('Email delivery failed');
                }
            },
            close: () => pool.close(),
        };
    },
    log(metadata) {
        console.info('[apply-email-viewers] dry run', metadata);
    },
}, { ...corsHeaders, 'Access-Control-Allow-Methods': 'POST, OPTIONS' }));
