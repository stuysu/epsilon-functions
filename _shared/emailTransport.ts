import nodemailer from 'nodemailer';

const options = {
    host: Deno.env.get('NODEMAILER_HOST')!,
    port: Number(Deno.env.get('NODEMAILER_PORT')!),
    secure: Deno.env.get('NODEMAILER_SECURE')! === 'true',
    /* nodemailer otherwise greets as [127.0.0.1], which Google's relay refuses */
    name: 'stuysu.org',
    /* no login when the relay trusts the server's IP */
    auth: Deno.env.get('NODEMAILER_EMAIL')
        ? {
            user: Deno.env.get('NODEMAILER_EMAIL')!,
            pass: Deno.env.get('NODEMAILER_PASSWORD')!,
        }
        : undefined,
    connectionTimeout: 5000,
    socketTimeout: 5000,
    greetingTimeout: 5000,
};

type Transporter = ReturnType<typeof nodemailer.createTransport>;
type Mail = Parameters<Transporter['sendMail']>[0];

/* a 421 before the message is sent ("try again later") delivered nothing,
   so one retry can't send twice */
const retryRefused = <T extends Transporter>(transport: T): T => {
    const send = transport.sendMail.bind(transport);
    transport.sendMail = (async (mail: Mail) => {
        try {
            return await send(mail);
        } catch (e) {
            const err = e as { responseCode?: number; command?: string };
            const early = ['CONN', 'EHLO', 'HELO'].includes(err.command ?? '');
            if (err.responseCode !== 421 || !early) throw e;
            await new Promise((r) => setTimeout(r, 2000));
            return send(mail);
        }
    }) as T['sendMail'];
    return transport;
};

const Transport = retryRefused(nodemailer.createTransport(options));

export type PooledTransport = {
    sendMail: typeof Transport.sendMail;
    close: () => void;
};

/* reuses a few connections for many messages; close() it when done */
export const pooledTransport = (maxConnections = 5): PooledTransport =>
    retryRefused(
        nodemailer.createTransport({
            ...options,
            pool: true,
            maxConnections,
            maxMessages: 200,
        }),
    );

export default Transport;
