import { withCors } from '../_shared/cors.ts';
import { getCaller } from '../_shared/auth.ts';
import {
    isId,
    LIMITS,
    readJson,
    rpcErrorResponse,
    textProblem,
} from '../_shared/http.ts';
import {
    emailCoHostMembers,
    emailHost,
    emailInvites,
    fetchShareMeetings,
} from '../_shared/roomShare.ts';

/*
 * Room shares, for club leaders. The database functions check who may do
 * what; this sends the emails.
 *   invite:  { host_meeting_id, organization_ids }        host's leaders
 *   respond: { host_meeting_id, organization_id, accept,
 *              title?, description?, is_public? }          invited club
 *   remove:  { host_meeting_id, organization_id }          host's leaders
 */

const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
        headers: { 'Content-Type': 'application/json' },
    });

Deno.serve(withCors(async (req: Request) => {
    const caller = await getCaller(req);
    if (caller instanceof Response) return caller;
    const { client } = caller;

    const body = await readJson(req);
    if (!body) return new Response('Invalid request body.', { status: 400 });
    if (!isId(body.host_meeting_id)) {
        return new Response('Missing or invalid meeting.', { status: 400 });
    }
    const hostId: number = body.host_meeting_id;

    if (body.action === 'invite') {
        const orgIds = body.organization_ids;
        if (
            !Array.isArray(orgIds) || !orgIds.length || orgIds.length > 3 ||
            !orgIds.every(isId)
        ) {
            return new Response('Choose up to 3 clubs to invite.', {
                status: 400,
            });
        }
        const { data, error } = await client.rpc('invite_room_share', {
            host_meeting: hostId,
            org_ids: orgIds,
        });
        if (error) return rpcErrorResponse(error, 'Could not send invites.');
        const invited = (data ?? []) as number[];
        const [host] = await fetchShareMeetings({ id: hostId });
        const unemailed = host && invited.length
            ? await emailInvites(host, invited)
            : [];
        return json({ invited, unemailed });
    }

    if (!isId(body.organization_id)) {
        return new Response('Missing or invalid club.', { status: 400 });
    }
    const orgId: number = body.organization_id;

    if (body.action === 'respond') {
        if (typeof body.accept !== 'boolean') {
            return new Response('Choose accept or decline.', { status: 400 });
        }
        if (body.accept) {
            const textError = textProblem(
                body.title,
                'Meeting title',
                LIMITS.meetingTitle,
            ) ?? textProblem(
                body.description,
                'Meeting description',
                LIMITS.meetingDescription,
                false,
            );
            if (textError) return new Response(textError, { status: 400 });
            if (typeof body.is_public !== 'boolean') {
                return new Response('Choose public or private.', {
                    status: 400,
                });
            }
        }
        /* for the host email */
        const [host] = await fetchShareMeetings({ id: hostId });
        const { data: meetingId, error } = await client.rpc(
            'respond_room_share',
            {
                host_meeting: hostId,
                org_id: orgId,
                accept: body.accept,
                meeting_title: body.accept ? body.title.trim() : null,
                meeting_description: body.accept
                    ? body.description ?? ''
                    : null,
                public_meeting: body.accept ? body.is_public : null,
            },
        );
        if (error) {
            return rpcErrorResponse(error, 'Could not answer the invite.');
        }

        if (host) {
            await emailHost(host, orgId, body.accept ? 'accepted' : 'declined');
        }
        if (body.accept && meetingId) {
            const meetings = await fetchShareMeetings({ id: meetingId });
            await emailCoHostMembers(
                meetings,
                'This email is to let you know of an upcoming meeting. The details of which are below.',
                '{ORG_NAME} scheduled a meeting | Epsilon',
            );
            return json({ meeting: meetings[0] ?? { id: meetingId } });
        }
        return json({ meeting: null });
    }

    if (body.action === 'remove') {
        /* the club's meeting, if it accepted, so its members can be told */
        const coHost = (await fetchShareMeetings({ hostId })).filter((m) =>
            m.organization_id === orgId
        );
        /* invite_only: a Withdraw never cancels a club that already accepted */
        const { data, error } = await client.rpc('remove_room_share', {
            host_meeting: hostId,
            org_id: orgId,
            invite_only: body.invite_only === true,
        });
        if (error) return rpcErrorResponse(error, 'Could not remove the club.');
        const result = data as { removed: 'invite' | 'meeting' };
        if (
            result.removed === 'meeting' && coHost.length &&
            new Date(coHost[0].end_time) > new Date()
        ) {
            await emailCoHostMembers(
                coHost,
                'This email is to let you know that the meeting listed below is *CANCELED* because the host club is no longer sharing its room.',
                '{ORG_NAME} canceled a meeting | Epsilon',
            );
        }
        return json(result);
    }

    return new Response('Unknown action.', { status: 400 });
}));
