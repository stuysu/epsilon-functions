import { withCors } from '../_shared/cors.ts';
import {
    canManageClubs,
    checkAdvisor,
    ERR_MAX_ROOMS,
    isApprovedClub,
    isValidMeeting,
    MEETING_CAP_CODE,
    outsideSchoolProblem,
    sendOrgEmail,
} from '../_shared/utils.ts';
import supabaseAdmin from '../_shared/supabaseAdmin.ts';
import {
    dbErrorStatus,
    isId,
    LIMITS,
    readJson,
    textProblem,
} from '../_shared/http.ts';
import { getCaller } from '../_shared/auth.ts';
import { meetingEmailText } from '../_shared/emails.ts';
import { emailInvites } from '../_shared/roomShare.ts';
type BodyType = {
    organization_id: number;
    title: string;
    description: string;
    room_id?: number | null;
    outside_school?: boolean;
    start_time: string;
    end_time: string;
    advisor?: string | null;
};

const returnSelect = `
            id,
            title,
            description,
            advisor,
            start_time,
            end_time,
            outside_school,
            rooms (
                id,
                name,
                floor,
                approval_required
            )
        `;

Deno.serve(withCors(async (req: Request) => {
    const caller = await getCaller(req);
    if (caller instanceof Response) return caller;
    const { client, authUser: user, user: siteUser } = caller;

    const bodyJson = await readJson(req);
    if (!bodyJson) {
        return new Response('Invalid JSON body.', { status: 400 });
    }
    if (
        bodyJson.room_id !== undefined && bodyJson.room_id !== null &&
        !isId(bodyJson.room_id)
    ) {
        return new Response('Invalid room.', { status: 400 });
    }
    const locationError = outsideSchoolProblem(bodyJson);
    if (locationError) return new Response(locationError, { status: 400 });
    if (
        bodyJson.advisor !== undefined && bodyJson.advisor !== null &&
        typeof bodyJson.advisor !== 'string'
    ) {
        return new Response('Invalid advisor.', { status: 400 });
    }
    const textError = textProblem(
        bodyJson.title,
        'Meeting title',
        LIMITS.meetingTitle,
    ) ?? textProblem(
        bodyJson.description,
        'Meeting description',
        LIMITS.meetingDescription,
        false,
    );
    if (textError) return new Response(textError, { status: 400 });
    const advisor = bodyJson.advisor?.trim() || null;
    const body: BodyType = {
        organization_id: bodyJson.organization_id,
        title: bodyJson.title.trim(),
        description: bodyJson.description ?? '',
        room_id: bodyJson.room_id,
        outside_school: bodyJson.outside_school === true,
        start_time: bodyJson.start_time,
        end_time: bodyJson.end_time,
        advisor: advisor,
    };

    if (!body.organization_id || !body.title) {
        return new Response('Missing field', { status: 400 });
    }
    if (!isId(body.organization_id)) {
        return new Response('Invalid club.', { status: 400 });
    }
    /* clubs to invite to share the room */
    const shareWith = bodyJson.share_with ?? [];
    if (
        !Array.isArray(shareWith) || shareWith.length > 3 ||
        !shareWith.every(isId)
    ) {
        return new Response('Choose up to 3 clubs to share with.', {
            status: 400,
        });
    }

    /* the insert below skips RLS, so check the caller's role here */
    if (!(await canManageClubs(user.email))) {
        const { data: leaderMembership, error: membershipError } =
            await supabaseAdmin
                .from('memberships')
                .select('id')
                .eq('organization_id', body.organization_id)
                .eq('user_id', siteUser.id)
                .eq('active', true)
                .in('role', ['ADMIN', 'CREATOR', 'ADVISOR'])
                .limit(1);
        if (membershipError) {
            return new Response('Failed to check permissions.', {
                status: 500,
            });
        }
        if (!leaderMembership || !leaderMembership.length) {
            return new Response(
                'You must be a leader or advisor of this club to schedule its meetings.',
                { status: 403 },
            );
        }
        const approved = await isApprovedClub(body.organization_id);
        if (approved === null) {
            return new Response('Failed to check the club.', {
                status: 500,
            });
        }
        if (!approved) {
            return new Response(
                'Only approved Clubs can schedule meetings.',
                { status: 403 },
            );
        }
    }

    /* catch bad invites before the meeting exists */
    const invitees = shareWith.filter((id: number) =>
        id !== body.organization_id
    );
    if (invitees.length) {
        const { data: clubs, error } = await supabaseAdmin.from(
            'organizations',
        )
            .select('id, name, state')
            .in('id', invitees);
        if (error) {
            return new Response('Failed to check the clubs to invite.', {
                status: 500,
            });
        }
        const bad = invitees.filter((id: number) => {
            const club = clubs?.find((c) => c.id === id);
            return !club || !['UNLOCKED', 'ADMIN'].includes(club.state);
        });
        if (bad.length) {
            const names = bad.map((id: number) =>
                clubs?.find((c) => c.id === id)?.name ?? `#${id}`
            );
            return new Response(
                `These clubs can't be invited: ${names.join(', ')}`,
                { status: 400 },
            );
        }
    }

    /* time (+ room) validation */
    const validationError = await isValidMeeting(
        body.start_time,
        body.end_time,
        body.room_id,
        undefined,
        body.organization_id,
    );
    if (validationError) {
        return new Response(validationError, {
            status: 400,
        });
    }

    const advisorCheck = await checkAdvisor(body.advisor, body.room_id);
    if (advisorCheck.error) {
        return new Response(advisorCheck.error, { status: 400 });
    }
    body.advisor = advisorCheck.advisor;

    type rtyp = {
        id: number;
        title: string;
        description: string;
        advisor: string | null;
        start_time: string;
        end_time: string;
        outside_school: boolean;
        rooms: {
            id: number;
            name: string;
            floor: number;
            approval_required: boolean;
        };
    };
    const { data: createMeetingData, error: createMeetingError } =
        await supabaseAdmin.from('meetings')
            .insert({
                organization_id: body.organization_id,
                title: body.title,
                description: body.description,
                room_id: body.room_id,
                outside_school: body.outside_school,
                start_time: body.start_time,
                end_time: body.end_time,
                advisor: body.advisor,
            })
            .select(returnSelect)
            .returns<rtyp[]>();

    /* the room was blocked after the check above */
    if (createMeetingError?.code === 'RB001') {
        return new Response('This room is blocked on that day.', {
            status: 409,
        });
    }
    if (createMeetingError?.code === MEETING_CAP_CODE) {
        return new Response(ERR_MAX_ROOMS, { status: 400 });
    }
    /* another booking for this room landed first */
    if (createMeetingError?.code === '23P01') {
        return new Response(
            'That room was just booked for this time. Choose another room or time.',
            { status: 409 },
        );
    }
    if (createMeetingError || !createMeetingData || !createMeetingData.length) {
        return new Response('Could not create meeting.', {
            status: dbErrorStatus(createMeetingError),
        });
    }

    /* send out emails */
    const emailText = meetingEmailText(
        'This email is to let you know of an upcoming meeting. The details of which are below.',
        createMeetingData[0],
    );

    const emailSubject = `{ORG_NAME} scheduled a meeting | Epsilon`;

    // faculty always hear about meetings; silent only skips members
    const sent = await sendOrgEmail(
        body.organization_id,
        emailSubject,
        emailText,
        true,
        false,
        bodyJson.silent === true,
    );
    if (!sent) {
        console.error(
            `[create-meeting] email failed for meeting ${
                createMeetingData[0].id
            }`,
        );
    }

    /* the meeting stands even if the invites fail */
    let invited: number[] = [];
    let shareError: string | null = null;
    if (shareWith.length) {
        const { data, error } = await client.rpc('invite_room_share', {
            host_meeting: createMeetingData[0].id,
            org_ids: shareWith,
        });
        if (error) {
            console.error('[create-meeting] invites failed', error);
            shareError = error.code?.startsWith('RS')
                ? error.message
                : 'The meeting was created, but the invites could not be sent.';
        } else {
            invited = data ?? [];
            await emailInvites(
                {
                    ...createMeetingData[0],
                    organization_id: body.organization_id,
                },
                invited,
            );
        }
    }

    return new Response(
        JSON.stringify({
            ...createMeetingData[0],
            invited,
            share_error: shareError,
        }),
        {
            headers: { 'Content-Type': 'application/json' },
        },
    );
}));
