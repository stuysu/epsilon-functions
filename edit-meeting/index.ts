import { withCors } from '../_shared/cors.ts';
import {
    canManageClubs,
    checkAdvisor,
    ERR_MAX_ROOMS,
    isApprovedClub,
    isValidMeeting,
    MEETING_CAP_CODE,
    outsideSchoolProblem,
    type PastPolicy,
    sendOrgEmail,
} from '../_shared/utils.ts';
import supabaseAdmin from '../_shared/supabaseAdmin.ts';
import {
    BUSY,
    dbErrorStatus,
    isId,
    LIMITS,
    readJson,
    textProblem,
} from '../_shared/http.ts';
import { getCaller } from '../_shared/auth.ts';
import { meetingEmailText } from '../_shared/emails.ts';
import {
    emailCoHostMembers,
    fetchShareMeetings,
} from '../_shared/roomShare.ts';
type BodyType = {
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
            organization_id,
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
    const { client: supabaseClient, authUser: user, user: siteUser } = caller;

    /* bodyJson here also includes: id <- meeting id, silent */
    const bodyJson = await readJson(req);
    if (!bodyJson) {
        return new Response('Invalid request body.', { status: 400 });
    }
    if (!isId(bodyJson.id)) {
        return new Response('Missing or invalid meeting id.', { status: 400 });
    }
    if (
        bodyJson.advisor !== undefined && bodyJson.advisor !== null &&
        typeof bodyJson.advisor !== 'string'
    ) {
        return new Response('Invalid advisor.', { status: 400 });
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
        bodyJson.title !== undefined &&
        (typeof bodyJson.title !== 'string' || !bodyJson.title.trim())
    ) {
        return new Response('Missing meeting title.', { status: 400 });
    }
    const textError = textProblem(
        bodyJson.title,
        'Meeting title',
        LIMITS.meetingTitle,
        false,
    ) ?? textProblem(
        bodyJson.description,
        'Meeting description',
        LIMITS.meetingDescription,
        false,
    );
    if (textError) return new Response(textError, { status: 400 });
    const advisorOmitted = bodyJson.advisor === undefined;
    const advisor = bodyJson.advisor?.trim() || null;

    const body: BodyType = {
        title: bodyJson.title?.trim(),
        description: bodyJson.description,
        room_id: bodyJson.room_id,
        start_time: bodyJson.start_time,
        end_time: bodyJson.end_time,
        advisor: advisor,
    };
    /* choosing a room ends outside of school; choosing outside drops the room */
    if (bodyJson.outside_school === true) {
        body.room_id = null;
        body.outside_school = true;
    } else if (
        bodyJson.outside_school === false || isId(bodyJson.room_id)
    ) {
        body.outside_school = false;
    }

    const { data: existingMeeting } = await supabaseClient.from('meetings')
        .select(
            'title, description, start_time, end_time, advisor, room_id, outside_school, organization_id, host_meeting_id',
        )
        .eq('id', bodyJson.id)
        .maybeSingle();

    if (!existingMeeting) {
        return new Response('Meeting not found.', { status: 404 });
    }

    /* the meeting's org comes from the DB, never from the request body */
    const organizationId: number = existingMeeting.organization_id;
    if (
        bodyJson.organization_id !== undefined &&
        bodyJson.organization_id !== null &&
        Number(bodyJson.organization_id) !== organizationId
    ) {
        return new Response(
            'organization_id does not match the meeting.',
            { status: 400 },
        );
    }

    const siteAdmin = await canManageClubs(user.email);
    if (!siteAdmin) {
        const { data: adminMembership, error: membershipError } =
            await supabaseAdmin
                .from('memberships')
                .select('id')
                .eq('organization_id', organizationId)
                .eq('user_id', siteUser.id)
                .eq('active', true)
                .in('role', ['ADMIN', 'CREATOR', 'ADVISOR'])
                .limit(1);
        if (membershipError) {
            return new Response('Failed to check permissions.', {
                status: 500,
            });
        }
        if (!adminMembership || !adminMembership.length) {
            return new Response(
                'You must be a leader or advisor of this club to edit its meetings.',
                { status: 403 },
            );
        }
        const approved = await isApprovedClub(organizationId);
        if (approved === null) {
            return new Response('Failed to check the club.', {
                status: 500,
            });
        }
        if (!approved) {
            return new Response(
                'Only approved Clubs can edit meetings.',
                { status: 403 },
            );
        }
    }
    const now = new Date();
    if (!siteAdmin && new Date(existingMeeting.end_time) <= now) {
        return new Response(
            'This meeting has already ended and can no longer be edited.',
            { status: 403 },
        );
    }

    /* a co-host meeting keeps its host's room, time and advisor */
    const hostId: number | null = existingMeeting.host_meeting_id;
    if (hostId) {
        delete body.room_id;
        delete body.outside_school;
        delete (body as Partial<BodyType>).start_time;
        delete (body as Partial<BodyType>).end_time;
        delete body.advisor;
    }

    let pastPolicy: PastPolicy = 'none';
    if (siteAdmin) {
        pastPolicy = 'any';
    } else if (
        new Date(existingMeeting.start_time) <= now &&
        new Date(body.start_time).getTime() ===
            new Date(existingMeeting.start_time).getTime()
    ) {
        pastPolicy = 'started';
    }

    /* when the room isn't being changed, still check the meeting's current
       room against the new times */
    const validationError = hostId ? '' : await isValidMeeting(
        body.start_time,
        body.end_time,
        body.room_id === undefined ? existingMeeting.room_id : body.room_id,
        bodyJson.id,
        organizationId,
        pastPolicy,
    );
    if (validationError) {
        return new Response(
            validationError,
            {
                status: 400,
            },
        );
    }

    const advisorCheck: { advisor: string | null; error?: string } = hostId
        ? { advisor: null }
        : await checkAdvisor(
            advisorOmitted ? existingMeeting.advisor : body.advisor,
            body.room_id === undefined ? existingMeeting.room_id : body.room_id,
            existingMeeting.advisor,
        );
    if (advisorCheck.error) {
        return new Response(advisorCheck.error, { status: 400 });
    }
    if (advisorOmitted || hostId) {
        delete body.advisor;
    } else {
        body.advisor = advisorCheck.advisor;
    }

    type rtyp = {
        id: number;
        title: string;
        description: string;
        advisor: string | null;
        start_time: string;
        end_time: string;
        organization_id: number;
        outside_school: boolean;
        rooms: {
            id: number;
            name: string;
            floor: number;
            approval_required: boolean;
        };
    };
    /* permissions were checked above; direct leader updates are blocked by RLS */
    const { data: updateMeetingData, error: updateMeetingError } =
        await supabaseAdmin.from('meetings')
            .update(body)
            .eq('id', bodyJson.id)
            .select(returnSelect)
            .returns<rtyp[]>();

    /* the room was blocked after the check above */
    if (updateMeetingError?.code === 'RB001') {
        return new Response('This room is blocked on that day.', {
            status: 409,
        });
    }
    if (updateMeetingError?.code === MEETING_CAP_CODE) {
        return new Response(ERR_MAX_ROOMS, { status: 400 });
    }
    /* another booking for this room landed first */
    if (updateMeetingError?.code === '23P01') {
        return new Response(
            'That room was just booked for this time. Choose another room or time.',
            { status: 409 },
        );
    }
    if (updateMeetingError?.code === '40P01') {
        return new Response(BUSY, { status: 409 });
    }
    /* deleted since we read it, e.g. by Force Reserve */
    if (!updateMeetingError && updateMeetingData?.length === 0) {
        return new Response('This meeting was cancelled.', { status: 404 });
    }
    if (updateMeetingError || !updateMeetingData || !updateMeetingData.length) {
        console.error('[edit-meeting] update failed', updateMeetingError);
        return new Response('Could not update meeting.', {
            status: dbErrorStatus(updateMeetingError),
        });
    }

    /* email all members of organization */
    const emailText = meetingEmailText(
        'This email is to let you know of an updated meeting. The details of which are below.',
        updateMeetingData[0],
    );

    const emailSubject = `{ORG_NAME} updated a meeting | Epsilon`;

    /* nothing people would notice changed, or it's already over: no email */
    const updated = updateMeetingData[0];
    const visibleChange = updated.title !== existingMeeting.title ||
        updated.description !== existingMeeting.description ||
        (updated.advisor ?? null) !== (existingMeeting.advisor ?? null) ||
        (updated.rooms?.id ?? null) !== (existingMeeting.room_id ?? null) ||
        updated.outside_school !== existingMeeting.outside_school ||
        new Date(updated.start_time).getTime() !==
            new Date(existingMeeting.start_time).getTime() ||
        new Date(updated.end_time).getTime() !==
            new Date(existingMeeting.end_time).getTime();
    const ended = new Date(updated.end_time) <= new Date();

    // faculty always hear about meetings; silent only skips members
    const sent = !visibleChange || ended || await sendOrgEmail(
        updated.organization_id,
        emailSubject,
        emailText,
        true,
        false,
        bodyJson.silent === true,
    );
    if (!sent) {
        console.error(`[edit-meeting] email failed for meeting ${bodyJson.id}`);
    }

    /* a host's move carries its co-hosts along, so tell their members too */
    const moved = (updated.rooms?.id ?? null) !==
            (existingMeeting.room_id ?? null) ||
        updated.outside_school !== existingMeeting.outside_school ||
        new Date(updated.start_time).getTime() !==
            new Date(existingMeeting.start_time).getTime() ||
        new Date(updated.end_time).getTime() !==
            new Date(existingMeeting.end_time).getTime() ||
        (updated.advisor ?? null) !== (existingMeeting.advisor ?? null);
    if (!hostId && moved && !ended) {
        const coHosts = await fetchShareMeetings({ hostId: bodyJson.id });
        await emailCoHostMembers(
            coHosts,
            'This email is to let you know of an updated meeting: the club sharing this room changed its room or time. The details of which are below.',
            '{ORG_NAME} updated a meeting | Epsilon',
            bodyJson.silent === true,
        );
    }

    return new Response(
        JSON.stringify({
            ...updateMeetingData[0],
        }),
        {
            headers: { 'Content-Type': 'application/json' },
        },
    );
}));
