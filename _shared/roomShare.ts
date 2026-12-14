import supabaseAdmin from './supabaseAdmin.ts';
import { footer, siteUrl } from './strings.ts';
import { formatNewYork } from './time.ts';
import { SEND_CONCURRENCY, sendOrgEmail } from './utils.ts';
import { pooledTransport } from './emailTransport.ts';
import { meetingEmailText } from './emails.ts';

export type Club = { id: number; name: string; url: string };

export type ShareMeeting = {
    id: number;
    organization_id: number;
    title: string;
    description: string;
    start_time: string;
    end_time: string;
    advisor?: string | null;
    host_meeting_id?: number | null;
    outside_school?: boolean;
    rooms?: { name: string } | null;
};

export const SHARE_MEETING_SELECT =
    'id, organization_id, title, description, start_time, end_time, advisor, host_meeting_id, outside_school, rooms ( id, name )';

export const fetchClubs = async (ids: number[]): Promise<Map<number, Club>> => {
    const clubs = new Map<number, Club>();
    if (!ids.length) return clubs;
    const { data } = await supabaseAdmin.from('organizations')
        .select('id, name, url')
        .in('id', ids);
    for (const club of data ?? []) clubs.set(club.id, club);
    return clubs;
};

export const fetchShareMeetings = async (
    filter: { id?: number; hostId?: number },
): Promise<ShareMeeting[]> => {
    if (!filter.id && !filter.hostId) return [];
    let query = supabaseAdmin.from('meetings').select(SHARE_MEETING_SELECT);
    if (filter.id) query = query.eq('id', filter.id);
    if (filter.hostId) query = query.eq('host_meeting_id', filter.hostId);
    const { data, error } = await query.returns<ShareMeeting[]>();
    if (error) console.error('[roomShare] meetings fetch failed', error);
    return data ?? [];
};

const when = (meeting: ShareMeeting) =>
    `${formatNewYork(meeting.start_time)}${
        meeting.outside_school
            ? ' outside of school'
            : meeting.rooms?.name
            ? ` in room ${meeting.rooms.name}`
            : ''
    }`;

const schedulerLink = (club?: Club) =>
    club ? `${siteUrl()}/${club.url}/admin/scheduler` : siteUrl();

/* emails each club's leaders at once; returns the clubs that weren't emailed */
const emailLeaders = async (
    letters: { orgId: number; subject: string; text: string }[],
): Promise<number[]> => {
    if (!letters.length) return [];
    const transport = pooledTransport(SEND_CONCURRENCY);
    const sent = await Promise.allSettled(letters.map((letter) =>
        sendOrgEmail(
            letter.orgId,
            letter.subject,
            letter.text + footer,
            false,
            true,
            false,
            transport,
        )
    ));
    transport.close();
    const failed = letters.filter((_, i) => {
        const result = sent[i];
        return result.status === 'rejected' || !result.value;
    }).map((letter) => letter.orgId);
    if (failed.length) console.error('[roomShare] unemailed clubs', failed);
    return failed;
};

export const emailInvites = async (host: ShareMeeting, orgIds: number[]) => {
    const clubs = await fetchClubs([host.organization_id, ...orgIds]);
    const hostName = clubs.get(host.organization_id)?.name ?? 'Another club';
    return emailLeaders(orgIds.map((orgId) => ({
        orgId,
        subject: `${hostName} invited {ORG_NAME} to share a room | Epsilon`,
        text: `Dear {ORG_NAME} leaders,

${hostName} invited {ORG_NAME} to share their meeting "${host.title}" on ${
            when(host)
        }.

Accept or decline on your Scheduler page: ${schedulerLink(clubs.get(orgId))}`,
    })));
};

/* tells the host's leaders a club answered or left */
export const emailHost = async (
    host: ShareMeeting,
    orgId: number,
    news: 'accepted' | 'declined' | 'left',
) => {
    const clubs = await fetchClubs([host.organization_id, orgId]);
    const clubName = clubs.get(orgId)?.name ?? 'A club';
    const lines = {
        accepted: `${clubName} accepted your invite and will share`,
        declined: `${clubName} declined your invite to share`,
        left: `${clubName} cancelled its meeting and no longer shares`,
    };
    return emailLeaders([{
        orgId: host.organization_id,
        subject: news === 'left'
            ? `${clubName} left your room share | Epsilon`
            : `${clubName} ${news} your room share | Epsilon`,
        text: `Dear {ORG_NAME} leaders,

${lines[news]} "${host.title}" on ${when(host)}.

Manage the meeting on your Scheduler page: ${
            schedulerLink(clubs.get(host.organization_id))
        }`,
    }]);
};

/* the usual meeting email to each co-host club's members; silent skips
   members, like it does for the host */
export const emailCoHostMembers = async (
    coHosts: ShareMeeting[],
    news: string,
    subject: string,
    silent = false,
) => {
    if (!coHosts.length) return [];
    const transport = pooledTransport(SEND_CONCURRENCY);
    const sent = await Promise.allSettled(coHosts.map((meeting) =>
        sendOrgEmail(
            meeting.organization_id,
            subject,
            meetingEmailText(news, meeting),
            true,
            false,
            silent,
            transport,
        )
    ));
    transport.close();
    return coHosts.filter((_, i) => {
        const result = sent[i];
        return result.status === 'rejected' || !result.value;
    }).map((meeting) => meeting.organization_id);
};
