/**
 * # Calendar tools
 *
 * Google Calendar for the same accounts as the Gmail tools. They register on
 * the Gmail server, so they get the same `account` argument (v2) or inbox
 * name (v1). Accounts that signed in before the Calendar scope was asked for
 * get a clear "reconnect" error instead of Google's 403.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Calendar } from "../auth/google.js";

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });

const RECONNECT =
  "This account has not given Calendar access. Reconnect it: open the connector's connect page, add this account again, tick the Calendar box on Google's screen, then press Done.";

/** Google says "insufficient scopes" with a 403; turn that into a step the user can take. */
const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    const err = e as { code?: number; status?: number; message?: string };
    const status = err.code ?? err.status;
    if (status === 403 && /insufficient|scope|permission/i.test(err.message ?? "")) throw new Error(RECONNECT);
    throw e;
  }
};

const when = z
  .object({
    date_time: z.string().optional().describe("RFC 3339, e.g. 2026-12-24T15:00:00-08:00"),
    date: z.string().optional().describe("All-day events: YYYY-MM-DD (end date is exclusive)"),
    time_zone: z.string().optional().describe("IANA zone, e.g. America/Los_Angeles"),
  })
  .describe("Give date_time or date");

const toWhen = (w: z.infer<typeof when>) => ({ dateTime: w.date_time, date: w.date, timeZone: w.time_zone });

const sendUpdates = z
  .enum(["none", "all", "externalOnly"])
  .default("none")
  .describe('Notify guests. Default "none": guests get no email.');

const eventFields = {
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: when.optional(),
  end: when.optional(),
  attendees: z.array(z.string()).optional().describe("Guest emails"),
  recurrence: z.array(z.string()).optional().describe('RRULE lines, e.g. ["RRULE:FREQ=WEEKLY;COUNT=4"]'),
  color_id: z.string().optional(),
  transparency: z.enum(["opaque", "transparent"]).optional().describe('"transparent" = shows as free'),
  visibility: z.enum(["default", "public", "private", "confidential"]).optional(),
  reminders_minutes: z.array(z.number().int()).optional().describe("Popup reminders, minutes before start"),
};

type EventArgs = { [K in keyof typeof eventFields]?: z.infer<(typeof eventFields)[K]> };

const toBody = (a: EventArgs) => {
  const body: Record<string, unknown> = {};
  if (a.summary !== undefined) body.summary = a.summary;
  if (a.description !== undefined) body.description = a.description;
  if (a.location !== undefined) body.location = a.location;
  if (a.start) body.start = toWhen(a.start);
  if (a.end) body.end = toWhen(a.end);
  if (a.attendees) body.attendees = a.attendees.map((email) => ({ email }));
  if (a.recurrence) body.recurrence = a.recurrence;
  if (a.color_id !== undefined) body.colorId = a.color_id;
  if (a.transparency) body.transparency = a.transparency;
  if (a.visibility) body.visibility = a.visibility;
  if (a.reminders_minutes)
    body.reminders = {
      useDefault: false,
      overrides: a.reminders_minutes.map((minutes) => ({ method: "popup", minutes })),
    };
  return body;
};

/** Keeps tool output short: the fields an agent needs, not Google's whole object. */
// biome-ignore lint/suspicious/noExplicitAny: Google's event type is wide
const brief = (e: any) => ({
  id: e.id,
  summary: e.summary,
  start: e.start,
  end: e.end,
  location: e.location,
  status: e.status,
  html_link: e.htmlLink,
  recurring_event_id: e.recurringEventId,
  attendees: e.attendees?.map((a: { email?: string; responseStatus?: string }) => `${a.email} (${a.responseStatus})`),
  organizer: e.organizer?.email,
  hangout_link: e.hangoutLink,
  all_day: Boolean(e.start?.date),
  my_response: e.attendees?.find((a: { self?: boolean }) => a.self)?.responseStatus,
  video_link:
    e.hangoutLink ??
    e.conferenceData?.entryPoints?.find((p: { entryPointType?: string }) => p.entryPointType === "video")?.uri,
  reminders: e.reminders,
  transparency: e.transparency,
});

export const registerCalendarTools = (server: McpServer, calendar: () => Calendar) => {
  const calendarId = z.string().default("primary").describe('"primary" or an id from calendar_list_calendars');

  server.registerTool(
    "calendar_list_calendars",
    {
      description: "List the calendars this account can see, with ids and access role.",
      annotations: { readOnlyHint: true },
    },
    async () =>
      guard(async () => {
        const { data } = await calendar().calendarList.list({ maxResults: 250 });
        return json(
          (data.items ?? []).map((c) => ({
            id: c.id,
            summary: c.summaryOverride ?? c.summary,
            primary: c.primary ?? false,
            access_role: c.accessRole,
            time_zone: c.timeZone,
          })),
        );
      }),
  );

  server.registerTool(
    "calendar_list_events",
    {
      description:
        "List events in a time range (recurring events expanded), ordered by start. Defaults: from now, 50 events.",
      inputSchema: {
        calendar_id: calendarId,
        time_min: z.string().optional().describe("RFC 3339 lower bound; default now"),
        time_max: z.string().optional().describe("RFC 3339 upper bound"),
        query: z.string().optional().describe("Free text match on summary, description, location, guests"),
        max_results: z.number().int().min(1).max(250).default(50),
        page_token: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ calendar_id, time_min, time_max, query, max_results, page_token }) =>
      guard(async () => {
        const { data } = await calendar().events.list({
          calendarId: calendar_id,
          timeMin: time_min ?? new Date().toISOString(),
          timeMax: time_max,
          q: query,
          maxResults: max_results,
          pageToken: page_token,
          singleEvents: true,
          orderBy: "startTime",
        });
        return json({
          time_zone: data.timeZone,
          events: (data.items ?? []).map(brief),
          next_page_token: data.nextPageToken,
        });
      }),
  );

  server.registerTool(
    "calendar_get_event",
    {
      description: "Get one event in full (description, guests, conference data).",
      inputSchema: { calendar_id: calendarId, event_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ calendar_id, event_id }) =>
      guard(async () => json((await calendar().events.get({ calendarId: calendar_id, eventId: event_id })).data)),
  );

  server.registerTool(
    "calendar_free_busy",
    {
      description: "Busy blocks for one or more calendars between two times.",
      inputSchema: {
        time_min: z.string().describe("RFC 3339"),
        time_max: z.string().describe("RFC 3339"),
        calendar_ids: z.array(z.string()).default(["primary"]),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ time_min, time_max, calendar_ids }) =>
      guard(async () => {
        const { data } = await calendar().freebusy.query({
          requestBody: { timeMin: time_min, timeMax: time_max, items: calendar_ids.map((id) => ({ id })) },
        });
        return json(data.calendars);
      }),
  );

  server.registerTool(
    "calendar_create_event",
    {
      description: 'Create an event. Guests get no email unless send_updates is "all".',
      inputSchema: {
        calendar_id: calendarId,
        ...eventFields,
        summary: z.string(),
        start: when,
        end: when,
        send_updates: sendUpdates,
      },
    },
    async ({ calendar_id, send_updates, ...args }) =>
      guard(async () => {
        const { data } = await calendar().events.insert({
          calendarId: calendar_id,
          sendUpdates: send_updates,
          requestBody: toBody(args),
        });
        return json(brief(data));
      }),
  );

  server.registerTool(
    "calendar_update_event",
    {
      description:
        'Change an event. Only the fields you pass change. Guests get no email unless send_updates is "all".',
      inputSchema: { calendar_id: calendarId, event_id: z.string(), ...eventFields, send_updates: sendUpdates },
    },
    async ({ calendar_id, event_id, send_updates, ...args }) =>
      guard(async () => {
        const { data } = await calendar().events.patch({
          calendarId: calendar_id,
          eventId: event_id,
          sendUpdates: send_updates,
          requestBody: toBody(args),
        });
        return json(brief(data));
      }),
  );

  server.registerTool(
    "calendar_delete_event",
    {
      description: 'Delete an event. Guests get no email unless send_updates is "all".',
      inputSchema: { calendar_id: calendarId, event_id: z.string(), send_updates: sendUpdates },
      annotations: { destructiveHint: true },
    },
    async ({ calendar_id, event_id, send_updates }) =>
      guard(async () => {
        await calendar().events.delete({ calendarId: calendar_id, eventId: event_id, sendUpdates: send_updates });
        return json({ deleted: event_id });
      }),
  );

  server.registerTool(
    "calendar_respond_to_event",
    {
      description: "RSVP to an invite on this account's calendar. The organizer is told.",
      inputSchema: {
        calendar_id: calendarId,
        event_id: z.string(),
        response: z.enum(["accepted", "declined", "tentative"]),
      },
    },
    async ({ calendar_id, event_id, response }) =>
      guard(async () => {
        const cal = calendar();
        const { data: me } = await cal.calendarList.get({ calendarId: calendar_id });
        const { data: ev } = await cal.events.get({ calendarId: calendar_id, eventId: event_id });
        const self = ev.attendees?.find((a) => a.self) ?? ev.attendees?.find((a) => a.email === me.id);
        if (!self) throw new Error("This account is not a guest on that event");
        const { data } = await cal.events.patch({
          calendarId: calendar_id,
          eventId: event_id,
          sendUpdates: "all",
          requestBody: { attendees: ev.attendees?.map((a) => (a === self ? { ...a, responseStatus: response } : a)) },
        });
        return json(brief(data));
      }),
  );
};
