#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { createEditorClient } from "./forward.js";

const SERVER_NAME = "ic-editor-mcp";
const SERVER_VERSION = "0.1.0";
const MAX_ARGUMENT_BYTES = 1024 * 1024;

const documentIdSchema = z.string().min(1);
const clipRefSchema = z.string().min(1);
const revisionSchema = z.number().int().min(0);

const jsonValueSchema = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ]),
);

const fieldPathSchema = z.array(z.string().min(1)).min(1);

const operationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("setValue"),
      fieldPath: fieldPathSchema,
      value: jsonValueSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("unsetValue"),
      fieldPath: fieldPathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("upsertKeyframe"),
      fieldPath: fieldPathSchema,
      value: jsonValueSchema,
      atSeconds: z.number().finite().min(0),
    })
    .strict(),
]);

const editorContextInput = z.object({}).strict();

const workspaceOpenInput = z
  .object({
    directory: z.string().min(1).optional(),
    create: z.boolean().optional(),
  })
  .strict();

const scriptListInput = z
  .object({
    query: z.string().optional(),
    limit: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
  })
  .strict();

const scriptOpenInput = z
  .object({
    path: z.string().min(1),
    create: z.boolean().optional(),
  })
  .strict();

const clipInspectInput = z
  .object({
    documentId: documentIdSchema,
    clipId: z.string().min(1).optional(),
    clipRef: clipRefSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.clipId === undefined) !== (value.clipRef === undefined),
    {
      message: "Provide exactly one of clipId or clipRef",
      path: ["clipId"],
    },
  );

const objectSchemaInput = z
  .object({
    documentId: documentIdSchema,
    clipRef: clipRefSchema,
  })
  .strict();

const schemaQueryInput = z
  .object({
    trackType: z.string().min(1),
    objectName: z.string().min(1).optional(),
    clipType: z.string().min(1).optional(),
    extensionId: z.string().min(1).optional(),
    fieldPath: fieldPathSchema.optional(),
  })
  .strict();

const legacyObjectEditInput = z
  .object({
    documentId: documentIdSchema,
    clipRef: clipRefSchema,
    expectedRevision: revisionSchema,
    schemaRevision: z.string().min(1),
    operations: z.array(operationSchema).min(1),
  })
  .strict();

const timeSchema = z.number().finite().nonnegative();
const durationSchema = z.number().finite().refine((value) => value !== 0, "Duration must be nonzero; negative values mean unlimited duration.");
const identifier = z.string().min(1);
const frame = z.object({ time: timeSchema, value: jsonValueSchema }).strict();
const frameOperation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("upsert"), time: timeSchema, value: jsonValueSchema }).strict(),
  z.object({ op: z.literal("delete"), time: timeSchema }).strict(),
]);
const frames = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("replace"), frames: z.array(frame) }).strict(),
  z.object({ mode: z.literal("patch"), operations: z.array(frameOperation).min(1).max(256) }).strict(),
]);
const directObjectEditInput = z.object({
  documentId: documentIdSchema,
  clipId: identifier.describe("Clip ID or clipRef returned by script_read for an unnamed or ambiguous clip."),
  expectedRevision: revisionSchema.optional(),
  schemaRevision: identifier.optional(),
  objects: z.array(z.object({
    path: identifier.describe("Exact field path, e.g. position.x."),
    value: jsonValueSchema.optional(),
    unsetValue: z.literal(true).optional(),
    keyframes: frames.optional().describe("Replace all keyframes or patch individual times in clip-local seconds."),
  }).strict().refine((entry) => (entry.value !== undefined || entry.unsetValue || entry.keyframes)
    && !(entry.unsetValue && entry.value !== undefined), "Specify value, unsetValue or keyframes; value and unsetValue are mutually exclusive.")).min(1).max(256),
}).strict();
const objectEditInput = z.union([directObjectEditInput, legacyObjectEditInput]);

const documentOperation = (op, fields) => z.object({ op: z.literal(op), ...fields }).strict();
const fieldsMap = z.record(jsonValueSchema);
const scriptEditInput = z.object({
  documentId: documentIdSchema,
  expectedRevision: revisionSchema.optional(),
  operations: z.array(z.discriminatedUnion("op", [
    documentOperation("track.add", { trackType: identifier }),
    documentOperation("track.update", { trackId: identifier, name: z.string().optional(), toIndex: revisionSchema.optional() }),
    documentOperation("track.remove", { trackId: identifier }),
    documentOperation("clip.add", { trackId: identifier, startTime: timeSchema, duration: durationSchema, clipId: identifier.optional() }),
    documentOperation("clip.update", { clipId: identifier, trackId: identifier.optional(), startTime: timeSchema.optional(), duration: durationSchema.optional() }),
    documentOperation("clip.remove", { clipId: identifier }),
    documentOperation("meta.set", { fields: fieldsMap }),
    documentOperation("meta.unset", { fields: z.array(identifier).min(1) }),
    documentOperation("trigger.add", { trigger: fieldsMap }),
    documentOperation("trigger.update", { triggerId: identifier, fields: fieldsMap }),
    documentOperation("trigger.remove", { triggerId: identifier }),
    documentOperation("trigger.move", { triggerId: identifier, toIndex: revisionSchema }),
  ])).min(1).max(256),
}).strict();
const scriptReadInput = z.object({
  documentId: documentIdSchema,
  section: z.enum(["timeline", "meta", "triggers", "clip"]),
  clipId: identifier.optional().describe("Required for section=clip. Accepts the ID or clipRef returned by the timeline."),
}).strict().refine(({ section, clipId }) => (section === "clip") === (clipId !== undefined), "clipId is required only for section=clip.");

const scriptSaveInput = z
  .object({
    documentId: documentIdSchema,
    expectedRevision: revisionSchema,
  })
  .strict();

const REGISTRY_KINDS = [
  "item",
  "block",
  "entity_type",
  "sound",
  "biome",
  "dimension",
  "structure",
  "advancement",
];

const fieldSchemaInput = z.object({
  domain: z.enum(["object", "meta", "trigger"]),
  field: identifier.max(256),
  trackType: identifier.max(128).optional(),
  clipType: identifier.max(128).optional(),
  extensionId: identifier.max(128).optional(),
  triggerType: identifier.max(128).optional(),
}).strict();
const registrySearchInput = z.object({
  kind: z.enum(REGISTRY_KINDS),
  query: z.string().max(256).optional().describe("Case-insensitive substring or * wildcard."),
  namespace: z.string().max(128).regex(/^[a-z0-9_.-]+$/).optional(),
  mode: z.enum(["ids", "namespaces"]).optional().describe("List compact ID groups or namespace names with counts."),
  limit: revisionSchema.min(1).max(100).optional(),
  offset: revisionSchema.max(1000000).optional(),
}).strict();

const coordinate = z.number().finite();
const point = z.object({ x: coordinate, y: coordinate, z: coordinate }).strict();
const pose = z.object({ position: point, yaw: coordinate, pitch: coordinate }).strict();
const geometryOperation = z.discriminatedUnion("op", [
  documentOperation("look_at", { from: point, to: point }),
  documentOperation("direction", { yaw: coordinate, pitch: coordinate }),
  documentOperation("offset", { pose, forward: coordinate, right: coordinate, up: coordinate }),
]);
const geometryInput = z.object({ operations: z.array(geometryOperation).min(1).max(100) }).strict();

function inputFrom(schema) {
  const generated = zodToJsonSchema(schema, { $refStrategy: "root" });
  return { ...generated, type: "object" };
}

function resultSchema(properties, required) {
  return { type: "object", properties, required, additionalProperties: true };
}

const resultFields = {
  text: { type: "string" },
  integer: { type: "integer" },
  object: { type: "object" },
  array: { type: "array", items: { type: "object" } },
};

function structuredTool(name, description, schema, properties, required, readOnlyHint) {
  return { name, description, schema, inputSchema: inputFrom(schema),
    outputSchema: resultSchema(properties, required), annotations: { readOnlyHint } };
}

function direction(yaw, pitch) {
  const radians = Math.PI / 180;
  const yawAngle = (yaw % 360) * radians;
  const pitchAngle = (pitch % 360) * radians;
  return { x: -Math.sin(yawAngle) * Math.cos(pitchAngle), y: -Math.sin(pitchAngle), z: Math.cos(yawAngle) * Math.cos(pitchAngle) };
}

function calculateGeometry({ operations }) {
  const results = operations.map((operation, index) => {
    const { op } = operation;
    if (op === "direction") return { op, direction: direction(operation.yaw, operation.pitch) };
    if (op === "offset") {
      const { pose: { position, yaw, pitch }, forward, right, up } = operation;
      const forwardAxis = direction(yaw, 0);
      const rightAxis = direction(yaw + 90, 0);
      const next = { x: position.x + forwardAxis.x * forward + rightAxis.x * right,
        y: position.y + up, z: position.z + forwardAxis.z * forward + rightAxis.z * right };
      if (!Object.values(next).every(Number.isFinite)) throw Object.assign(new Error("Offset exceeds numeric range."), { code: "invalid_geometry", details: { index } });
      return { op, position: next, yaw, pitch };
    }
    const { from, to } = operation;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dz = to.z - from.z;
    const horizontalDistance = Math.hypot(dx, dz);
    const distance = Math.hypot(dx, dy, dz);
    if (distance === 0 || !Number.isFinite(distance)) throw Object.assign(new Error("Look-at points must have a finite nonzero distance."), { code: "invalid_geometry", details: { index } });
    const degrees = 180 / Math.PI;
    return { op, yaw: horizontalDistance === 0 ? 0 : Math.atan2(-dx, dz) * degrees,
      pitch: -Math.atan2(dy, horizontalDistance) * degrees, distance, horizontalDistance };
  });
  return { results };
}
const NAMESPACED_ID = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

const registryQueryInput = z
  .object({
    kind: z.enum(REGISTRY_KINDS),
    query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .strict();

const nearbyEntitiesInput = z
  .object({
    radius: z.number().min(1).max(128).default(32),
    typeId: z
      .string()
      .min(1)
      .max(256)
      .regex(NAMESPACED_ID, "typeId must be a namespaced id like minecraft:zombie")
      .optional(),
    query: z.string().max(256).optional(),
    limit: z.number().int().min(1).max(100).default(20),
  })
  .strict();

const documentIdProperty = {
  type: "string",
  minLength: 1,
  description: "Document identifier returned by script_open.",
};

const clipRefProperty = {
  type: "string",
  minLength: 1,
  description: "Document-level clip address returned by clip_inspect.",
};

const fieldPathProperty = {
  type: "array",
  minItems: 1,
  items: { type: "string", minLength: 1 },
  description: "Field path segments exactly as returned by object_schema.",
};

const toolDefinitions = [
  structuredTool("script_read", "Read the open script's timeline, metadata, triggers or one clip. The timeline supplies track and clip IDs for editing.", scriptReadInput,
    { documentId: resultFields.text, section: resultFields.text, revision: resultFields.integer, timeline: resultFields.object, meta: resultFields.object, triggers: resultFields.array, clip: resultFields.object }, ["documentId", "section", "revision"], true),
  structuredTool("script_edit", "Apply one atomic batch of track, clip, metadata or trigger edits to the open script. Start times are timeline seconds. Call script_save to persist edits.", scriptEditInput,
    { documentId: resultFields.text, revision: resultFields.integer, applied: resultFields.integer, results: resultFields.array, created: resultFields.object }, ["revision", "applied", "results", "created"], false),
  structuredTool("field_schema", "Read one field's type, defaults, constraints and authoring semantics. Specify domain and, for an object, its track type.", fieldSchemaInput,
    { domain: resultFields.text, field: resultFields.text, type: resultFields.text, constraints: resultFields.object, semanticNotes: resultFields.array }, ["domain", "field", "type", "constraints"], true),
  structuredTool("registry_search", "Search a game registry or discover its namespaces. IDs are grouped by namespace. Results are filtered before pagination.", registrySearchInput,
    { kind: resultFields.text, mode: resultFields.text, groups: resultFields.array, total: resultFields.integer }, ["kind", "mode", "groups", "total"], true),
  structuredTool("player_state", "Read the current player's dimension and feet position from the connected game.", editorContextInput,
    { dimension: resultFields.text, position: resultFields.object }, ["dimension", "position"], true),
  { ...structuredTool("pose_calculate", "Batch Minecraft look-at, angle-to-direction and horizontal local offset calculations. Angles are degrees; local up is world +Y.", geometryInput,
    { results: resultFields.array }, ["results"], true), execute: calculateGeometry },
  {
    name: "editor_context",
    description:
      "Return the editor host type, supported methods, current workspace and open document.",
    schema: editorContextInput,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "workspace_open",
    description:
      "Open the editor's selected workspace, or open/create the submitted game directory.",
    schema: workspaceOpenInput,
    inputSchema: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          minLength: 1,
          description: "Game directory to open.",
        },
        create: {
          type: "boolean",
          description: "Whether the workspace may be initialized when absent.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "script_list",
    description:
      "List workspace-relative script paths, optionally filtered and paginated.",
    schema: scriptListInput,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Filter text." },
        limit: { type: "integer", minimum: 1, description: "Maximum results." },
        offset: { type: "integer", minimum: 0, description: "Result offset." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "script_open",
    description:
      "Open a workspace-relative script path, or explicitly create a new script.",
    schema: scriptOpenInput,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1,
          description: "Workspace-relative script path.",
        },
        create: {
          type: "boolean",
          description: "Create the script when it does not exist.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "clip_inspect",
    description:
      "Inspect one clip by its literal clipId or by a document-level clipRef returned by a previous query.",
    schema: clipInspectInput,
    inputSchema: {
      type: "object",
      properties: {
        documentId: documentIdProperty,
        clipId: {
          type: "string",
          minLength: 1,
          description: "Literal clip identifier stored in the script.",
        },
        clipRef: clipRefProperty,
      },
      required: ["documentId"],
      oneOf: [{ required: ["clipId"] }, { required: ["clipRef"] }],
      additionalProperties: false,
    },
  },
  {
    name: "object_schema",
    description:
      "Query the editable schema for the clip addressed by documentId and clipRef.",
    schema: objectSchemaInput,
    inputSchema: {
      type: "object",
      properties: {
        documentId: documentIdProperty,
        clipRef: clipRefProperty,
      },
      required: ["documentId", "clipRef"],
      additionalProperties: false,
    },
  },
  {
    name: "schema_query",
    description:
      "Query the built-in schema shipped with this editor version by trackType, without opening a document or connecting to the game. Returns {source: \"builtin\", sourceCommit, trackType, fields} or one field when objectName or fieldPath narrows it down; extensionId disambiguates extension fields with the same name.",
    schema: schemaQueryInput,
    inputSchema: {
      type: "object",
      properties: {
        trackType: {
          type: "string",
          minLength: 1,
          description:
            "Track type as declared by the built-in catalog, such as CAMERA.",
        },
        objectName: {
          type: "string",
          minLength: 1,
          description:
            "Exact object key used by the script's `objects` map, such as \"position.x\", to select that single field.",
        },
        clipType: {
          type: "string",
          minLength: 1,
          description:
            "Optional clip type whose registered fields are included in the query.",
        },
        extensionId: {
          type: "string",
          minLength: 1,
          description:
            "Extension registration id used to disambiguate fields that share a name.",
        },
        fieldPath: fieldPathProperty,
      },
      required: ["trackType"],
      additionalProperties: false,
    },
  },
  structuredTool("object_edit", "Edit a clip's fields in one batch by clip ID. Set or unset fixed values, replace whole keyframe sets or patch individual frames. Call script_save to persist. Legacy clipRef-based calls are accepted.", objectEditInput,
    { documentId: resultFields.text, revision: resultFields.integer, applied: resultFields.integer, results: resultFields.array }, ["revision", "applied", "results"], false),
  {
    name: "script_save",
    description:
      "Save the open document at the expected revision.",
    schema: scriptSaveInput,
    inputSchema: {
      type: "object",
      properties: {
        documentId: documentIdProperty,
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "Revision returned by the host for the open document.",
        },
      },
      required: ["documentId", "expectedRevision"],
      additionalProperties: false,
    },
  },
  {
    name: "registry_query",
    description:
      "Search the game registry snapshot for item, block, entity type, sound, biome, dimension, structure or advancement ids.",
    schema: registryQueryInput,
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: REGISTRY_KINDS,
          description: "Registry category to search.",
        },
        query: {
          type: "string",
          maxLength: 256,
          description:
            "Case-insensitive filter text; an empty or omitted filter returns the first entries.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Maximum number of matches.",
        },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  },
  {
    name: "nearby_entities",
    description:
      "List entities near the player in the loaded game world, with distance and a command selector for each match.",
    schema: nearbyEntitiesInput,
    inputSchema: {
      type: "object",
      properties: {
        radius: {
          type: "number",
          minimum: 1,
          maximum: 128,
          default: 32,
          description: "Search radius in blocks.",
        },
        typeId: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[a-z0-9_.-]+:[a-z0-9_./-]+$",
          description:
            "Optional namespaced entity type filter, such as minecraft:zombie.",
        },
        query: {
          type: "string",
          maxLength: 256,
          description: "Optional case-insensitive filter on entity name or id.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
          description: "Maximum number of matches.",
        },
      },
      additionalProperties: false,
    },
  },
];

const toolsByName = new Map(
  toolDefinitions.map((tool) => [tool.name, tool]),
);

function errorResult(code, message, details) {
  const payload = { code, message };
  if (details !== undefined) {
    payload.details = details;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

function hostErrorResult(error) {
  const code =
    error && typeof error.code === "string" && error.code.length > 0
      ? error.code
      : "host_error";
  const message =
    error && typeof error.message === "string" && error.message.length > 0
      ? error.message
      : String(error);
  return errorResult(code, message, error ? error.details : undefined);
}

function validationErrorResult(error) {
  return errorResult(
    "invalid_params",
    "Tool arguments failed strict validation.",
    error.issues.map((issue) => ({
      path: issue.path,
      code: issue.code,
      message: issue.message,
    })),
  );
}

function serializeArguments(args) {
  try {
    return JSON.stringify(args);
  } catch {
    return undefined;
  }
}

async function main() {
  const client = createEditorClient({
    url: process.env.IC_EDITOR_URL,
    token: process.env.IC_EDITOR_TOKEN,
  });

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions.map(({ name, description, inputSchema, outputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      ...(outputSchema === undefined ? {} : { outputSchema }),
      ...(annotations === undefined ? {} : { annotations }),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArguments } = request.params;
    const tool = toolsByName.get(name);
    if (!tool) {
      return errorResult("unknown_tool", `Unknown tool: ${name}`);
    }

    const args = rawArguments === undefined ? {} : rawArguments;
    const serialized = serializeArguments(args);
    if (
      serialized === undefined ||
      Buffer.byteLength(serialized, "utf8") > MAX_ARGUMENT_BYTES
    ) {
      return errorResult(
        "invalid_params",
        `Tool arguments must be serializable JSON no larger than ${MAX_ARGUMENT_BYTES} bytes.`,
      );
    }

    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      return validationErrorResult(parsed.error);
    }

    try {
      const result = tool.execute ? await tool.execute(parsed.data) : await client.call(name, parsed.data);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(tool.outputSchema !== undefined && result !== null && typeof result === "object" && !Array.isArray(result)
          ? { structuredContent: result } : {}),
      };
    } catch (error) {
      return hostErrorResult(error);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  const message =
    error && typeof error.message === "string" ? error.message : String(error);
  process.stderr.write(`${SERVER_NAME}: ${message}\n`);
  process.exitCode = 1;
});
