import { tasksApi } from "./google.js";

/** Thrown for bad tool arguments; reported back to the model as a tool error. */
export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

type Args = Record<string, unknown>;

interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run(args: Args, accessToken: string): Promise<unknown>;
}

// ---------- Google Tasks resource shapes (only the fields we use) ----------

interface TaskList {
  id: string;
  title: string;
  updated?: string;
}

interface Task {
  id: string;
  title?: string;
  notes?: string;
  status?: "needsAction" | "completed";
  due?: string;
  completed?: string;
  parent?: string;
  position?: string;
  updated?: string;
  hidden?: boolean;
  deleted?: boolean;
  webViewLink?: string;
}

interface Page<T> {
  items?: T[];
  nextPageToken?: string;
}

// ---------- argument helpers ----------

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ToolInputError(`"${key}" must be a string.`);
  return value;
}

function requiredString(args: Args, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined || value.trim() === "") {
    throw new ToolInputError(`"${key}" is required.`);
  }
  return value;
}

function optionalBoolean(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new ToolInputError(`"${key}" must be true or false.`);
  return value;
}

function optionalInteger(args: Args, key: string, min: number, max: number): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolInputError(`"${key}" must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function listId(args: Args): string {
  const id = optionalString(args, "taskListId") || "@default";
  return id === "@default" ? id : encodeURIComponent(id);
}

function taskId(args: Args): string {
  return encodeURIComponent(requiredString(args, "taskId"));
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Google Tasks stores only the date part of `due`, as RFC 3339 at midnight UTC.
 * Accepts YYYY-MM-DD or a full RFC 3339 timestamp and returns the API form.
 */
function normalizeDue(value: string): string {
  if (DATE_ONLY.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
      throw new ToolInputError(`"due" is not a real date: ${value}`);
    }
    return date.toISOString();
  }
  if (RFC3339.test(value) && !Number.isNaN(new Date(value).getTime())) {
    // Keep the calendar date the caller wrote, drop the time.
    return `${value.slice(0, 10)}T00:00:00.000Z`;
  }
  throw new ToolInputError(`"due" must look like 2027-01-14 or 2027-01-14T00:00:00Z.`);
}

/** Trims a task to the fields useful to the model. */
function slimTask(task: Task): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: task.id,
    title: task.title ?? "",
    status: task.status,
  };
  if (task.notes) out.notes = task.notes;
  if (task.due) out.due = task.due.slice(0, 10);
  if (task.completed) out.completed = task.completed;
  if (task.parent) out.parent = task.parent;
  if (task.hidden) out.hidden = true;
  if (task.deleted) out.deleted = true;
  out.position = task.position;
  out.updated = task.updated;
  if (task.webViewLink) out.webViewLink = task.webViewLink;
  return out;
}

async function collectPages<T>(
  fetchPage: (pageToken: string | undefined) => Promise<Page<T> | undefined>,
  limit: number,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let pageToken: string | undefined;
  do {
    const page = await fetchPage(pageToken);
    items.push(...(page?.items ?? []));
    pageToken = page?.nextPageToken;
  } while (pageToken && items.length < limit);
  return { items: items.slice(0, limit), truncated: Boolean(pageToken) || items.length > limit };
}

const taskListIdProperty = {
  type: "string",
  description:
    'ID of the task list. Use list_task_lists to find IDs. Defaults to "@default", the user\'s default list.',
};
const taskIdProperty = { type: "string", description: "ID of the task." };
const dueProperty = {
  type: "string",
  description:
    "Due date as YYYY-MM-DD. Google Tasks keeps only the date; any time of day is dropped.",
};

// ---------- tools ----------

export const tools: ToolDefinition[] = [
  {
    name: "list_task_lists",
    title: "List task lists",
    description: "List the user's Google Tasks lists with their IDs and titles.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, token) {
      const { items, truncated } = await collectPages<TaskList>(
        (pageToken) =>
          tasksApi<Page<TaskList>>(token, "GET", "/users/@me/lists", {
            query: { maxResults: 100, pageToken },
          }),
        1000,
      );
      return {
        taskLists: items.map((l) => ({ id: l.id, title: l.title, updated: l.updated })),
        truncated,
      };
    },
  },
  {
    name: "list_tasks",
    title: "List tasks",
    description:
      "List tasks in one task list, in the list's own order. By default only open tasks are returned; set showCompleted to include finished ones. Subtasks carry a parent ID.",
    inputSchema: {
      type: "object",
      properties: {
        taskListId: taskListIdProperty,
        showCompleted: {
          type: "boolean",
          description: "Include completed tasks (default false).",
        },
        dueMin: { type: "string", description: "Only tasks due on or after this date (YYYY-MM-DD)." },
        dueMax: { type: "string", description: "Only tasks due before this date (YYYY-MM-DD)." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Most tasks to return (default 200).",
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, token) {
      const showCompleted = optionalBoolean(args, "showCompleted") ?? false;
      const dueMin = optionalString(args, "dueMin");
      const dueMax = optionalString(args, "dueMax");
      const limit = optionalInteger(args, "limit", 1, 1000) ?? 200;
      const { items, truncated } = await collectPages<Task>(
        (pageToken) =>
          tasksApi<Page<Task>>(token, "GET", `/lists/${listId(args)}/tasks`, {
            query: {
              maxResults: 100,
              pageToken,
              showCompleted,
              // Tasks completed in Google's apps become hidden, so show hidden
              // ones whenever completed ones are wanted.
              showHidden: showCompleted,
              dueMin: dueMin ? normalizeDue(dueMin) : undefined,
              dueMax: dueMax ? normalizeDue(dueMax) : undefined,
            },
          }),
        limit,
      );
      items.sort((a, b) => (a.position ?? "").localeCompare(b.position ?? ""));
      return { tasks: items.map(slimTask), truncated };
    },
  },
  {
    name: "get_task",
    title: "Get a task",
    description: "Get one task by ID.",
    inputSchema: {
      type: "object",
      properties: { taskListId: taskListIdProperty, taskId: taskIdProperty },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, token) {
      const task = await tasksApi<Task>(token, "GET", `/lists/${listId(args)}/tasks/${taskId(args)}`);
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "create_task",
    title: "Create a task",
    description:
      "Create a task. It goes at the top of the list unless parent or previous says where. Use parent to make it a subtask.",
    inputSchema: {
      type: "object",
      properties: {
        taskListId: taskListIdProperty,
        title: { type: "string", description: "Title of the task." },
        notes: { type: "string", description: "Notes / description." },
        due: dueProperty,
        parent: { type: "string", description: "ID of the parent task, to create a subtask." },
        previous: {
          type: "string",
          description: "ID of the sibling task to place this one after.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, token) {
      const body: Record<string, unknown> = { title: requiredString(args, "title") };
      const notes = optionalString(args, "notes");
      const due = optionalString(args, "due");
      if (notes !== undefined) body.notes = notes;
      if (due) body.due = normalizeDue(due);
      const task = await tasksApi<Task>(token, "POST", `/lists/${listId(args)}/tasks`, {
        query: { parent: optionalString(args, "parent"), previous: optionalString(args, "previous") },
        body,
      });
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "update_task",
    title: "Update a task",
    description:
      "Change a task's title, notes or due date. Only the fields you pass change. Pass due as null to remove the due date, or notes as an empty string to clear notes.",
    inputSchema: {
      type: "object",
      properties: {
        taskListId: taskListIdProperty,
        taskId: taskIdProperty,
        title: { type: "string", description: "New title." },
        notes: { type: "string", description: "New notes (replaces the old notes)." },
        due: {
          type: ["string", "null"],
          description: "New due date as YYYY-MM-DD, or null to remove it.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, token) {
      const body: Record<string, unknown> = {};
      const title = optionalString(args, "title");
      const notes = optionalString(args, "notes");
      if (title !== undefined) {
        if (title.trim() === "") throw new ToolInputError(`"title" cannot be empty.`);
        body.title = title;
      }
      if (notes !== undefined) body.notes = notes;
      if (args.due === null) body.due = null;
      else {
        const due = optionalString(args, "due");
        if (due) body.due = normalizeDue(due);
      }
      if (Object.keys(body).length === 0) {
        throw new ToolInputError("Pass at least one of title, notes or due.");
      }
      const task = await tasksApi<Task>(token, "PATCH", `/lists/${listId(args)}/tasks/${taskId(args)}`, {
        body,
      });
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "complete_task",
    title: "Mark a task done",
    description: "Mark a task as completed.",
    inputSchema: {
      type: "object",
      properties: { taskListId: taskListIdProperty, taskId: taskIdProperty },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, token) {
      const task = await tasksApi<Task>(token, "PATCH", `/lists/${listId(args)}/tasks/${taskId(args)}`, {
        body: { status: "completed" },
      });
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "uncomplete_task",
    title: "Mark a task not done",
    description: "Mark a completed task as open (needs action) again.",
    inputSchema: {
      type: "object",
      properties: { taskListId: taskListIdProperty, taskId: taskIdProperty },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, token) {
      const task = await tasksApi<Task>(token, "PATCH", `/lists/${listId(args)}/tasks/${taskId(args)}`, {
        body: { status: "needsAction", completed: null },
      });
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "delete_task",
    title: "Delete a task",
    description: "Delete a task permanently. Its subtasks are deleted with it.",
    inputSchema: {
      type: "object",
      properties: { taskListId: taskListIdProperty, taskId: taskIdProperty },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(args, token) {
      await tasksApi(token, "DELETE", `/lists/${listId(args)}/tasks/${taskId(args)}`);
      return { deleted: true, taskId: requiredString(args, "taskId") };
    },
  },
  {
    name: "move_task",
    title: "Move a task",
    description:
      "Move a task: reorder it (previous), make it a subtask or top-level task (parent), or move it to another list (destinationTaskListId). With neither parent nor previous it goes to the top of the list.",
    inputSchema: {
      type: "object",
      properties: {
        taskListId: taskListIdProperty,
        taskId: taskIdProperty,
        parent: {
          type: "string",
          description: "New parent task ID. Leave out to make it a top-level task.",
        },
        previous: {
          type: "string",
          description: "Sibling task ID to place it after. Leave out to put it first.",
        },
        destinationTaskListId: {
          type: "string",
          description: "ID of another task list to move it into.",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, token) {
      const task = await tasksApi<Task>(
        token,
        "POST",
        `/lists/${listId(args)}/tasks/${taskId(args)}/move`,
        {
          query: {
            parent: optionalString(args, "parent"),
            previous: optionalString(args, "previous"),
            destinationTasklist: optionalString(args, "destinationTaskListId"),
          },
        },
      );
      return task ? slimTask(task) : null;
    },
  },
  {
    name: "create_task_list",
    title: "Create a task list",
    description: "Create a new task list.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string", description: "Title of the new list." } },
      required: ["title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(args, token) {
      const list = await tasksApi<TaskList>(token, "POST", "/users/@me/lists", {
        body: { title: requiredString(args, "title") },
      });
      return list ? { id: list.id, title: list.title } : null;
    },
  },
];

export const toolsByName = new Map(tools.map((t) => [t.name, t]));
