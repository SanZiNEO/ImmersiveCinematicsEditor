#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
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

const objectEditInput = z
  .object({
    documentId: documentIdSchema,
    clipRef: clipRefSchema,
    expectedRevision: revisionSchema,
    schemaRevision: z.string().min(1),
    operations: z.array(operationSchema).min(1),
  })
  .strict();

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

const operationJsonSchema = {
  oneOf: [
    {
      type: "object",
      properties: {
        kind: { const: "setValue" },
        fieldPath: fieldPathProperty,
        value: { description: "Any JSON value allowed by the field schema." },
      },
      required: ["kind", "fieldPath", "value"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { const: "unsetValue" },
        fieldPath: fieldPathProperty,
      },
      required: ["kind", "fieldPath"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { const: "upsertKeyframe" },
        fieldPath: fieldPathProperty,
        value: { description: "Any JSON value allowed by the field schema." },
        atSeconds: {
          type: "number",
          minimum: 0,
          description: "Time inside the clip, in seconds.",
        },
      },
      required: ["kind", "fieldPath", "value", "atSeconds"],
      additionalProperties: false,
    },
  ],
};

const toolDefinitions = [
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
  {
    name: "object_edit",
    description:
      "Apply a batch of field and keyframe edits atomically at the expected document revision.",
    schema: objectEditInput,
    inputSchema: {
      type: "object",
      properties: {
        documentId: documentIdProperty,
        clipRef: clipRefProperty,
        expectedRevision: {
          type: "integer",
          minimum: 0,
          description: "Revision returned by the host for the open document.",
        },
        schemaRevision: {
          type: "string",
          minLength: 1,
          description: "Schema revision returned by object_schema.",
        },
        operations: {
          type: "array",
          minItems: 1,
          items: operationJsonSchema,
        },
      },
      required: [
        "documentId",
        "clipRef",
        "expectedRevision",
        "schemaRevision",
        "operations",
      ],
      additionalProperties: false,
    },
  },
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
    tools: toolDefinitions.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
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
      const result = await client.call(name, parsed.data);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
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
