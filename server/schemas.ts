import { z } from "zod";
import { CHECKIN_PROMPT_MAX } from "./checkin-prompts.ts";
import { maxLeadMinutes } from "./recurrence.ts";
import { isSendblueReaction } from "./sendblue-service.ts";

/* Shared primitives ---------------------------------------------------------- */

export const iso = z.string().datetime({ offset: true });
export const nullableIso = iso.nullable().optional();
export const nullableId = z.string().min(1).max(100).nullable().optional();
export const priority = z.enum(["low", "normal", "high", "urgent"]).nullable();
export const status = z.enum(["pending", "in_progress", "blocked", "done", "cancelled"]);
export const memoryKind = z.enum(["fact", "note", "journal"]);
export const lifeAreaSource = z.enum(["agent", "user"]);

export const e164 = z.string().regex(
  /^\+[1-9]\d{7,14}$/,
  "Use an E.164 phone number such as +17185551234",
);

export const publicHttpsUrl = z.string().url().superRefine((value, context) => {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  const isLocalHostname = hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname === "127.0.0.1"
    || hostname === "::1"
    || /^10\./.test(hostname)
    || /^192\.168\./.test(hostname)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
  if (url.protocol !== "https:") {
    context.addIssue({ code: "custom", message: "Webhook URL must use HTTPS" });
  }
  if (isLocalHostname) {
    context.addIssue({
      code: "custom",
      message: "Twilio cannot reach localhost. Use a public HTTPS URL from ngrok, Cloudflare Tunnel, or your deployed app",
    });
  }
});

export const timezone = z.string().min(1).max(100).refine(value => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}, "Select a valid IANA timezone");

/**
 * How a repeating todo repeats, in the user's wall clock. The row's `due_at`
 * and `reminder_at` are derived from this, so a request that carries both is
 * read for the rule alone.
 */
export const recurrence = z.object({
  freq: z.enum(["daily", "weekly"]),
  interval: z.number().int().min(1).max(365).nullable().optional().transform(value => value ?? 1),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullable().optional()
    .transform(value => [...new Set(value ?? [])].sort((a, b) => a - b)),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour HH:MM time"),
  lead_minutes: z.number().int().min(0).max(1440).nullable().optional().transform(value => value ?? null),
}).strict().superRefine((value, context) => {
  if (value.freq === "weekly" && value.weekdays.length === 0) {
    context.addIssue({ code: "custom", path: ["weekdays"], message: "Pick at least one weekday" });
  }
  // The row moves to its next occurrence at the midnight after the previous
  // one, so a reminder further ahead than that would already be in the past
  // when it was scheduled and go out at midnight instead.
  if (value.lead_minutes !== null && value.lead_minutes > maxLeadMinutes(value)) {
    context.addIssue({
      code: "custom",
      path: ["lead_minutes"],
      message: `That reminder would fall before the previous occurrence is over; for this schedule it can be at most ${maxLeadMinutes(value)} minutes ahead`,
    });
  }
});
export const nullableRecurrence = recurrence.nullable().optional();

/* REST request schemas ------------------------------------------------------- */

export const subtaskCreate = z.object({
  title: z.string().trim().min(1).max(300),
  notes: z.string().max(20_000).nullable().optional(),
  priority: priority.optional(),
  due_at: nullableIso,
}).strict();

const todoFields = {
  title: z.string().trim().min(1).max(300),
  notes: z.string().max(20_000).nullable().optional(),
  category_id: nullableId,
  life_area_id: nullableId,
  life_area_source: lifeAreaSource.nullable().optional(),
  parent_id: nullableId,
  due_at: nullableIso,
  reminder_at: nullableIso,
  priority: priority.optional(),
  started_at: nullableIso,
  completed_at: nullableIso,
  recurrence: nullableRecurrence,
  /** Something the assistant says at the todo's time, rather than a task anyone does. */
  assistant_says: z.boolean().optional(),
};

export const todoCreate = z.object({
  ...todoFields,
  extra_reminders: z.array(iso).max(20).default([]),
  status: status.default("pending"),
  subtasks: z.array(subtaskCreate).max(50).nullable().optional(),
}).strict();

/*
 * Not derived from `todoCreate` with `.partial()`, because `.partial()` keeps
 * the create defaults: a patch that only renamed a task would still parse with
 * `status: "pending"` and `extra_reminders: []`, reopening a finished task and
 * dropping its extra reminders. Every field here is optional with no default,
 * so an absent key stays absent and the handler keeps the stored value.
 */
export const todoPatch = z.object({
  ...todoFields,
  extra_reminders: z.array(iso).max(20).optional(),
  status: status.optional(),
}).partial().strict()
  .refine((value) => Object.keys(value).length > 0, "No changes provided");

/** A note on a todo. Trimmed, so a blank one is refused rather than saved as whitespace. */
export const todoCommentBody = z.string().trim().min(1).max(4000);
export const todoCommentCreate = z.object({ body: todoCommentBody }).strict();

/**
 * One person's mood on a shared entry. The name may be left out by a tool, in
 * which case it is the speaker's; `mood_label` and `mood_score` on the entry
 * are then derived from the list rather than taken from the write.
 */
const personMood = z.object({
  // Blank reads as "the speaker", the same as null, so the hosted schema and this one agree.
  name: z.string().trim().max(60).nullable().optional(),
  // A word or two: the sentence they said belongs in the entry's content, and a
  // label that holds it crowds every other mood out of the pill.
  label: z.string().trim().min(1).max(32, "A mood label is a word or two, at most 32 characters; put the rest in content"),
  score: z.number().int().min(1).max(5),
}).strict();
const moods = z.array(personMood).max(20).nullable().optional();

export const memoryCreate = z.object({
  title: z.string().trim().max(300).nullable().optional(),
  content: z.string().trim().min(1).max(50_000),
  kind: memoryKind.default("note"),
  mood_label: z.string().trim().min(1).max(100).nullable().optional(),
  mood_score: z.number().int().min(1).max(5).nullable().optional(),
  moods,
  category_id: nullableId,
  life_area_id: nullableId,
  life_area_source: lifeAreaSource.nullable().optional(),
  occurred_at: nullableIso,
  review_worthy: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
}).strict();

export const memoryPatch = memoryCreate.partial()
  .refine((value) => Object.keys(value).length > 0, "No changes provided");

export const categoryCreate = z.object({
  kind: z.enum(["todo", "memory"]),
  name: z.string().trim().min(1).max(100),
  color: z.string().trim().min(1).max(40),
  icon: z.string().trim().max(80).nullable().optional(),
}).strict();

export const lifeAreaCreate = z.object({
  name: z.string().trim().min(1).max(80),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex color"),
}).strict();

/** The owner's wording for a check-in's ask. Blank is not a wording; send null to return to the default. */
const checkinPrompt = z.string().trim().min(1, "Write the ask, or clear it to use the default")
  .max(CHECKIN_PROMPT_MAX, `Keep the ask under ${CHECKIN_PROMPT_MAX} characters`);

/** The owner's Soul rides on every turn's context, so it stays a short list of rules rather than an essay. A group's has no cap. */
export const SOUL_MAX = 1200;
const soulText = z.string().trim().max(SOUL_MAX, `Keep the Soul under ${SOUL_MAX} characters`);
const groupSoulText = z.string().trim();
const assistantNickname = z.string().trim().min(2, "A nickname needs at least two letters").max(40)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} .'-]*$/u, "A nickname is letters, numbers, and spaces");

/** A request for the agent to draft an ask: which one, what it should be like, and the group when it is a group's. */
export const askDraftInput = z.object({
  kind: z.enum(["group_morning", "group_evening", "owner_evening"]),
  brief: z.string().trim().min(1, "Say what this check-in should be like").max(500, "Keep the brief under 500 characters"),
  life_area_id: z.string().trim().min(1).max(100).optional(),
  current: checkinPrompt.nullable().optional(),
}).strict().superRefine((value, context) => {
  if (value.kind !== "owner_evening" && value.life_area_id === undefined) {
    context.addIssue({ code: "custom", message: "Name the group chat's classification", path: ["life_area_id"] });
  }
  if (value.kind === "owner_evening" && value.life_area_id !== undefined) {
    context.addIssue({ code: "custom", message: "The owner's own evening has no group", path: ["life_area_id"] });
  }
});

/**
 * A patch may also set the check-in times a group chat's area carries: the
 * local `HH:MM` the chat is texted a morning note and an evening question, or
 * null to turn either off. The route refuses them on an area no group owns.
 */
export const lifeAreaPatch = lifeAreaCreate.partial().extend({
  morning_checkin_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour HH:MM time").nullable().optional(),
  evening_checkin_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour HH:MM time").nullable().optional(),
  /** Whether the owner is also texted a copy of the group's check-ins on their own number. */
  checkin_copy_to_owner: z.boolean().optional(),
  /** Whether pictures sent in this group are kept as files; off, they are still read but not stored. */
  keep_pictures: z.boolean().optional(),
  /** Whether the group is posted a week-in-review page on Sunday evening. */
  weekly_review_page: z.boolean().optional(),
  /** The owner's wording for each ask; null returns to the default. */
  morning_checkin_prompt: checkinPrompt.nullable().optional(),
  evening_checkin_prompt: checkinPrompt.nullable().optional(),
  /** How the assistant talks in this group; null clears it. */
  soul: groupSoulText.nullable().optional(),
  /** What the group calls the assistant, which it answers to like its own name. */
  assistant_nickname: assistantNickname.nullable().optional(),
  reply_mode: z.enum(["normal", "named_only"]).optional(),
}).strict().refine(value => Object.keys(value).length > 0, "No changes provided");

/** The owner's own Soul, edited in Settings; null or empty clears it. */
export const ownerSoulInput = z.object({ soul: soulText.nullable() }).strict();

export const reminderCreate = z.object({
  todo_id: z.string().min(1).max(100),
  reminder_at: iso,
  slot: z.enum(["primary", "extra"]).default("primary"),
}).strict();

/**
 * The auth token is optional so an already-connected account can edit the
 * number or webhook URL without re-pasting a credential the browser never
 * receives back; the route falls back to the stored token.
 */
export const twilioConfigInput = z.object({
  accountSid: z.string().regex(/^AC[a-fA-F0-9]{32}$/, "Invalid Twilio Account SID"),
  authToken: z.string().min(16).max(200).optional(),
  fromPhone: e164,
  webhookBaseUrl: publicHttpsUrl.optional(),
  configureWebhook: z.boolean().default(false),
}).strict().superRefine((value, context) => {
  if (value.configureWebhook && !value.webhookBaseUrl) {
    context.addIssue({
      code: "custom",
      path: ["webhookBaseUrl"],
      message: "A public HTTPS URL is required to configure Twilio webhooks",
    });
  }
});

/**
 * Sendblue issues an opaque key pair rather than a structured SID, so only the
 * shape is checked. The secret is optional for the same reason as the Twilio auth
 * token, and `configureWebhooks` is opt-in because registering the inbound URL
 * replaces it for every line on the account, not just the one being connected.
 */
export const sendblueConfigInput = z.object({
  apiKeyId: z.string().trim().min(8).max(200),
  apiSecret: z.string().trim().min(8).max(500).optional(),
  fromPhone: e164,
  webhookBaseUrl: publicHttpsUrl.optional(),
  configureWebhooks: z.boolean().default(false),
}).strict().superRefine((value, context) => {
  if (value.configureWebhooks && !value.webhookBaseUrl) {
    context.addIssue({
      code: "custom",
      path: ["webhookBaseUrl"],
      message: "A public HTTPS URL is required to configure Sendblue webhooks",
    });
  }
});

export const smsProviderInput = z.object({
  provider: z.enum(["twilio", "sendblue"]),
}).strict();

export const taskPreferencesInput = z.object({
  autoCompleteParent: z.boolean(),
}).strict();

/**
 * A classic API token authenticates against the site host itself, so the origin
 * is all that is kept: a pasted deep link would otherwise be prefixed onto every
 * request path.
 */
export const atlassianConfigInput = z.object({
  siteUrl: z.string().trim().url().superRefine((value, context) => {
    if (new URL(value).protocol !== "https:") {
      context.addIssue({ code: "custom", message: "Atlassian site URL must use HTTPS" });
    }
  }).transform(value => new URL(value).origin),
  email: z.string().trim().email(),
  apiToken: z.string().min(8).max(500),
}).strict();

export const clockTime = z.string().regex(/^\d{2}:\d{2}$/, "Use a 24-hour HH:MM time");

/**
 * A brief pins the boards and spaces it concerns so the worker can hand the agent
 * an enumerated list instead of leaving it to guess an opaque ID from the prompt
 * wording.
 */
export const digestBriefResource = z.object({
  type: z.enum(["jira_board", "confluence_space"]),
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().max(200).nullable().optional(),
}).strict();

export const digestBriefCreate = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(4000),
  sendTime: clockTime.default("08:00"),
  resources: z.array(digestBriefResource).max(20).default([]),
  enabled: z.boolean().default(true),
}).strict();

/*
 * Spelled out rather than derived with `.partial()`, because `.partial()` keeps
 * the create defaults: an absent key would still parse to `08:00`, `[]`, `true`
 * and the patch would overwrite the send time, unpin every board, and re-enable
 * a disabled brief. Every field here is optional with no default, so an absent
 * key stays absent and the handler falls back to the stored row.
 */
export const digestBriefPatch = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  sendTime: clockTime.optional(),
  resources: z.array(digestBriefResource).max(20).optional(),
  enabled: z.boolean().optional(),
}).strict()
  .refine((value) => Object.keys(value).length > 0, "No changes provided");

export const trustedContact = z.object({
  phone: e164,
  name: z.string().trim().min(1).max(60),
}).strict();

export const notificationInput = z.object({
  smsEnabled: z.boolean(),
  recipientPhone: e164.nullable(),
  timezone,
  dailyDigestEnabled: z.boolean(),
  dailyDigestTime: z.string().regex(/^\d{2}:\d{2}$/),
  digestIncludeTodos: z.boolean().default(false),
  digestIncludeOverdue: z.boolean().default(false),
  quietHoursStart: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  quietHoursEnd: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  trustedContacts: z.array(trustedContact).max(25).default([]),
  groupAllowAll: z.boolean().default(false),
  /** Whether the morning briefing links to a page of today's todos. */
  linkTodayPage: z.boolean().default(false),
  /** Local time of the owner's own evening check-in; null or absent leaves it off. */
  eveningCheckinTime: clockTime.nullable().default(null),
  /** The owner's wording for their evening ask; null or absent uses the default. */
  eveningCheckinPrompt: checkinPrompt.nullable().default(null),
}).strict().superRefine((value, context) => {
  const seen = new Set<string>();
  value.trustedContacts.forEach((contact, index) => {
    if (contact.phone === value.recipientPhone) {
      context.addIssue({
        code: "custom",
        path: ["trustedContacts", index, "phone"],
        message: "The recipient phone is already allowed and cannot be a trusted contact",
      });
    }
    if (seen.has(contact.phone)) {
      context.addIssue({
        code: "custom",
        path: ["trustedContacts", index, "phone"],
        message: "Each trusted contact can only be listed once",
      });
    }
    seen.add(contact.phone);
  });
});

/* Agent tool input schemas --------------------------------------------------- */

/*
 * These mirror `agent-studio/tools/client-tools.json`, which uses OpenAI strict
 * function schemas: every field is listed as required and unset values arrive as
 * null. Keys are therefore optional here while their values are validated as
 * strictly as the REST equivalents, so a partial call from the tool endpoint
 * still works but a bad enum or malformed timestamp never reaches SQLite.
 */

const entityId = z.string().min(1).max(100);
const confirmable = { confirmed: z.boolean().optional() };
const overridable = { override_user_classification: z.boolean().optional() };

const todoToolFields = {
  title: z.string().trim().min(1).max(300).nullable().optional(),
  notes: z.string().max(20_000).nullable().optional(),
  priority: priority.optional(),
  category_id: nullableId,
  life_area_id: nullableId,
  parent_id: nullableId,
  due_at: nullableIso,
  reminder_at: nullableIso,
  extra_reminders: z.array(iso).max(20).nullable().optional(),
  recurrence: nullableRecurrence,
  assistant_says: z.boolean().nullable().optional(),
};

/** A real calendar day as `YYYY-MM-DD`; `2026-02-31` is not one. */
function calendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A date the user named (`2026-09-24`) or an exact instant with its offset. */
const dateOrInstant = z.string().trim().refine(
  value => calendarDate(value) || iso.safeParse(value).success,
  "Use a YYYY-MM-DD date or an RFC 3339 date-time with an offset",
);

/** A range start: a date, an instant, or a `next_from` cursor (`<instant>#<rowid>`) handed back by the tool. */
const rangeStart = z.string().trim().refine(
  value => calendarDate(value) || iso.safeParse(value).success || /^(.+)#\d+$/.test(value) && iso.safeParse(value.replace(/#\d+$/, "")).success,
  "Use a YYYY-MM-DD date, an RFC 3339 date-time with an offset, or next_from as returned",
);

// The published schemas send null for "unchanged", so every field here accepts it.
const memoryToolFields = {
  kind: memoryKind.nullable().optional(),
  title: z.string().trim().max(300).nullable().optional(),
  content: z.string().trim().min(1).max(50_000).nullable().optional(),
  mood_label: z.string().trim().min(1).max(100).nullable().optional(),
  mood_score: z.number().int().min(1).max(5).nullable().optional(),
  moods,
  category_id: nullableId,
  life_area_id: nullableId,
  occurred_at: nullableIso,
  review_worthy: z.boolean().nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(80)).max(50).nullable().optional(),
};

const clearFields = <T extends readonly [string, ...string[]]>(values: T) =>
  z.array(z.enum(values)).optional();

/*
 * Sendblue takes one of six classic tapback names or exactly one emoji, with a
 * `-` prefix to take a reaction back. Checking it here rather than letting the
 * API say no keeps a model that sent "🔥🔥" or "sounds good" from spending a
 * round trip to learn it, and the error names the shape it should have used.
 */
const reaction = z.string()
  .refine(isSendblueReaction, "Use love, like, dislike, laugh, emphasize, question, or exactly one emoji");

/* Atlassian tool primitives. Every filter here is a hard filter on a remote
 * system, so each one stays bounded and the free-text fields stay short. */
const spaceKeys = z.array(z.string().trim().min(1).max(60)).max(20).nullable().optional();
const searchText = z.string().trim().min(1).max(300).nullable().optional();
const withinDays = (max: number) => z.coerce.number().int().min(1).max(max).nullable().optional();
const resultLimit = (max: number) => z.coerce.number().int().min(1).max(max).nullable().optional();

/** The aisles of the demo catalog, `server/catalog/walgreens-products.json`. */
export const PRODUCT_CATEGORIES = [
  "pain-fever", "cold-flu", "cough-throat", "allergy", "stomach", "sick-day", "sleep",
] as const;

/* Hosted pages ----------------------------------------------------------------
 * One flat block shape rather than a union: Agent Studio's strict mode wants
 * every property present on every object, so the published schema is this one
 * object with a nullable field per use. `normalizeBlocks` in `server/pages.ts`
 * then holds each type to the fields it actually needs. */
export const PAGE_BLOCK_TYPES = [
  "heading", "text", "checklist", "link", "image", "todos", "poll", "availability",
  "live_checklist", "progress", "countdown", "itinerary", "stats", "habits",
  "rotation", "mood_chart", "mood_heatmap",
] as const;

export const PAGE_TEMPLATES = [
  "today", "week", "pick_a_time", "shopping_list", "group_week_review", "chore_rotation", "trip",
  "weekly_review", "project", "meeting_prep", "jira_status", "habits", "mood_heatmap",
] as const;

export const TODO_BLOCK_RANGES = ["today", "week", "overdue", "done_week"] as const;

const pageLine = z.string().trim().min(1).max(200);

export const pageBlockInput = z.object({
  type: z.enum(PAGE_BLOCK_TYPES),
  id: z.string().trim().min(1).max(60).nullable().optional(),
  text: z.string().trim().max(2000).nullable().optional(),
  items: z.array(pageLine).max(40).nullable().optional(),
  slots: z.array(pageLine).max(12).nullable().optional(),
  url: z.string().trim().url().max(2000).nullable().optional(),
  /** Saved pictures (ids from `get_memory` or the turn's `pictures`): all of an image block's, or one per item of a checklist or itinerary ("" for an item with none). */
  attachment_ids: z.array(z.string().trim().max(80)).max(40).nullable().optional(),
  range: z.enum(TODO_BLOCK_RANGES).nullable().optional(),
  multi: z.boolean().nullable().optional(),
  closes_at: nullableIso,
  when: nullableIso,
  todo_id: nullableId,
  days: z.coerce.number().int().min(7).max(366).nullable().optional(),
}).strict();

const pageTitle = z.string().trim().min(1).max(120);
const pageExpiry = z.coerce.number().int().min(1).max(90).nullable().optional();

/** What `create_page` and `POST /api/pages` both take: a template, hand-written blocks, or a copy of an earlier page. */
export const pageCreate = z.object({
  template: z.enum(PAGE_TEMPLATES).nullable().optional(),
  title: pageTitle.nullable().optional(),
  blocks: z.array(pageBlockInput).max(40).nullable().optional(),
  items: z.array(pageLine).max(40).nullable().optional(),
  /** pick_a_time's times, held to a small grid when the blocks are checked, or trip's packing list. */
  slots: z.array(pageLine).max(40).nullable().optional(),
  when: nullableIso,
  todo_id: nullableId,
  closes_at: nullableIso,
  audience: z.enum(["owner", "shared"]).nullable().optional(),
  /** A group's thread_id from list_group_chats: files the page under that group, from the owner's own chat. */
  thread_id: nullableId,
  expires_in_days: pageExpiry,
  from_page_id: nullableId,
  shift_days: z.coerce.number().int().min(-365).max(365).nullable().optional(),
}).strict().refine(
  input => Boolean(input.template || input.blocks?.length || input.from_page_id),
  "Pass a template, blocks, or from_page_id",
);

export const pageUpdate = z.object({
  title: pageTitle.nullable().optional(),
  blocks: z.array(pageBlockInput).max(40).nullable().optional(),
  expires_in_days: pageExpiry,
}).strict().refine(
  input => input.title != null || input.blocks != null || input.expires_in_days != null,
  "No changes provided",
);

export const toolInput = {
  list_life_areas: z.object({}),
  get_review_evidence: z.object({
    year: z.coerce.number().int().min(2000).max(2100),
    quarter: z.coerce.number().int().min(1).max(4),
    timezone,
  }),
  get_reflection_evidence: z.object({
    preset: z.enum(["today", "week", "month", "custom"]),
    start_date: z.string().min(1).nullable().optional(),
    end_date: z.string().min(1).nullable().optional(),
    timezone,
    life_area_ids: z.array(z.string().min(1)).nullable().optional(),
    sources: z.array(z.enum(["memories", "todos"])).nullable().optional(),
  }),
  get_todo: z.object({ id: entityId }),
  list_todos: z.object({
    status: status.nullable().optional(),
    priority: priority.optional(),
    category_id: nullableId,
    life_area_id: nullableId,
    parent_id: nullableId,
    due_from: nullableIso,
    due_to: nullableIso,
    recurring: z.boolean().nullable().optional(),
    limit: z.coerce.number().int().min(1).max(200).nullable().optional(),
  }),
  create_todo: z.object({
    ...todoToolFields,
    title: z.string().trim().min(1).max(300),
    subtasks: z.array(z.object({
      title: z.string().trim().min(1).max(300),
      notes: z.string().max(20_000).nullable().optional(),
      priority: priority.optional(),
      due_at: nullableIso,
    })).max(50).nullable().optional(),
  }),
  update_todo: z.object({
    id: entityId,
    patch: z.object({
      ...todoToolFields,
      clear_fields: clearFields([
        "notes", "priority", "category_id", "life_area_id",
        "parent_id", "due_at", "reminder_at", "extra_reminders", "recurrence",
      ]),
    }).default({}),
    ...overridable,
  }),
  set_todo_status: z.object({ id: entityId, status }),
  add_todo_comment: z.object({ id: entityId, body: todoCommentBody }),
  delete_todo: z.object({ id: entityId, ...confirmable }),
  get_memory: z.object({ id: entityId }),
  create_memory: z.object({
    ...memoryToolFields,
    content: z.string().trim().min(1).max(50_000),
  }),
  update_memory: z.object({
    id: entityId,
    patch: z.object({
      ...memoryToolFields,
      clear_fields: clearFields([
        "title", "mood_label", "mood_score", "moods", "category_id",
        "life_area_id", "occurred_at", "tags",
      ]),
    }).default({}),
    ...overridable,
  }),
  delete_memory: z.object({ id: entityId, ...confirmable }),
  get_agenda: z.object({
    start_date: z.string().min(1),
    end_date: z.string().min(1),
    timezone: timezone.optional(),
  }),
  get_conversation_context: z.object({
    thread_id: entityId,
    message_id: z.string().min(1).max(100).nullable().optional(),
    limit: z.coerce.number().int().min(1).max(40).nullable().optional(),
  }),
  create_reminder: z.object({
    todo_id: entityId,
    reminder_at: iso,
    slot: z.enum(["primary", "extra"]).default("primary"),
  }),
  list_reminders: z.object({
    from: iso,
    to: iso,
    limit: z.coerce.number().int().min(1).max(100).nullable().optional(),
  }),
  update_reminder: z.object({ id: entityId, reminder_at: iso }),
  delete_reminder: z.object({ id: entityId, ...confirmable }),
  list_jira_boards: z.object({
    name_filter: z.string().trim().min(1).max(200).nullable().optional(),
    project_key: z.string().trim().min(1).max(100).nullable().optional(),
    include_columns: z.boolean().nullable().optional(),
    limit: resultLimit(50),
  }),
  list_jira_issues: z.object({
    board_id: z.coerce.number().int().positive().nullable().optional(),
    // "me" or an accountId from list_jira_users. Jira rejects usernames outright.
    assignee: z.string().trim().min(1).max(150).nullable().optional(),
    project_key: z.string().trim().min(1).max(100).nullable().optional(),
    status_ids: z.array(z.string().trim().min(1).max(40)).max(20).nullable().optional(),
    text: searchText,
    updated_within_days: withinDays(365),
    limit: resultLimit(50),
  }),
  get_jira_issue: z.object({
    key: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]*-\d+$/, "Use a Jira issue key such as ABC-123"),
    include_recent_changes: z.boolean().nullable().optional(),
  }),
  list_jira_users: z.object({
    query: z.string().trim().min(1).max(150),
    limit: resultLimit(50),
  }),
  list_confluence_spaces: z.object({
    keys: spaceKeys,
    limit: resultLimit(100),
  }),
  list_confluence_pages: z.object({
    space_keys: spaceKeys,
    text: searchText,
    modified_within_days: withinDays(365),
    mine_only: z.boolean().nullable().optional(),
    limit: resultLimit(50),
  }),
  get_confluence_page: z.object({
    id: z.string().trim().regex(/^\d+$/, "Confluence page IDs are numeric"),
  }),
  list_confluence_comments: z.object({
    space_keys: spaceKeys,
    within_days: withinDays(30),
    only_my_pages: z.boolean().nullable().optional(),
    limit: resultLimit(100),
  }),
  react_to_message: z.object({ reaction }),
  reply_in_thread: z.object({}),
  send_message: z.object({ text: z.string().trim().min(1).max(1500) }).strict(),
  name_group_chat: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
  remember_group_member: z.object({
    who: z.string().trim().min(1).max(60),
    name: z.string().trim().min(1).max(60),
    relationship: z.string().trim().min(1).max(120).nullable().optional(),
  }).strict(),
  read_conversation: z.object({
    thread_id: z.string().min(1).max(100).nullable().optional(),
    from: rangeStart,
    to: dateOrInstant.nullable().optional(),
    speaker: z.string().trim().min(1).max(60).nullable().optional(),
    limit: z.coerce.number().int().min(1).max(100).nullable().optional(),
    newest_first: z.boolean().nullable().optional(),
  }).strict(),
  stay_quiet: z.object({ reason: z.string().trim().min(1).max(200) }).strict(),
  list_group_chats: z.object({}).strict(),
  send_to_group: z.object({
    thread_id: z.string().min(1).max(100),
    text: z.string().trim().max(1500).nullable().optional(),
    image_url: z.string().trim().url().max(2000).nullable().optional(),
    reply_to_message_id: z.string().min(1).max(100).nullable().optional(),
  }).strict().refine(input => Boolean(input.text || input.image_url), "Pass text, image_url, or both"),
  react_in_group: z.object({
    thread_id: z.string().min(1).max(100),
    message_id: z.string().min(1).max(100),
    reaction,
  }).strict(),
  search_store_products: z.object({
    query: z.string().trim().min(1).max(200),
    category: z.enum(PRODUCT_CATEGORIES).nullable().optional(),
    // Dollars, as the user says them; the catalog stores cents.
    max_price: z.coerce.number().positive().max(1000).nullable().optional(),
    limit: resultLimit(10),
  }),
  send_product_cards: z.object({
    product_ids: z.array(entityId).min(1).max(3),
    note: z.string().trim().max(300).nullable().optional(),
  }),
  web_search: z.object({
    query: z.string().trim().min(1).max(300),
    limit: resultLimit(8),
  }),
  read_web_page: z.object({ url: z.string().trim().url().max(2000) }),
  find_gif: z.object({
    query: z.string().trim().min(1).max(100),
    limit: resultLimit(8),
  }),
  send_image: z.object({
    url: z.string().trim().url().max(2000),
    caption: z.string().trim().max(300).nullable().optional(),
  }),
  save_pictures: z.object({ count: z.number().int().min(1).max(4).nullable().optional() }).strict(),
  // Whether a cap applies depends on whose Soul it is, which the executor knows and this schema does not.
  update_soul: z.object({ soul: groupSoulText }),
  create_page: pageCreate,
  update_page: z.object({
    id: entityId,
    title: pageTitle.nullable().optional(),
    blocks: z.array(pageBlockInput).max(40).nullable().optional(),
    expires_in_days: pageExpiry,
  }).strict().refine(
    input => input.title != null || input.blocks != null || input.expires_in_days != null,
    "No changes provided",
  ),
  list_pages: z.object({ include_expired: z.boolean().nullable().optional() }).strict(),
  revoke_page: z.object({ id: entityId }).strict(),
  get_poll_results: z.object({ id: entityId }).strict(),
  send_to_contact: z.object({
    name: z.string().trim().min(1).max(60),
    text: z.string().trim().min(1).max(1500),
  }).strict(),
  update_group_settings: z.object({
    reply_mode: z.enum(["normal", "named_only"]).nullable().optional(),
    // "" clears the nickname; null leaves it alone.
    assistant_nickname: z.union([assistantNickname, z.literal("")]).nullable().optional(),
  }),
  // The owner's Echo devices and smart home, through the community alexa-mcp server (server/alexa-control.ts).
  list_home_devices: z.object({}).strict(),
  home_device_status: z.object({ name: z.string().trim().min(1).max(100) }).strict(),
  control_home_device: z.object({
    target: z.string().trim().min(1).max(100),
    target_kind: z.enum(["device", "group"]),
    action: z.enum(["on", "off"]).nullable().optional(),
    brightness: z.number().int().min(0).max(100).nullable().optional(),
  }).strict(),
  run_alexa_routine: z.object({ name: z.string().trim().min(1).max(100) }).strict(),
  speak_on_echo: z.object({
    text: z.string().trim().min(1).max(300),
    device: z.string().trim().min(1).max(100).nullable().optional(),
  }).strict(),
} as const;

export type ToolName = keyof typeof toolInput;
