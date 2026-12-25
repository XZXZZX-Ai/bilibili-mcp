import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import { SUPPORTED_LANGUAGES } from "../bilibili/types.js";

const name = { $ref: "#/$defs/name" };
const shortText = { $ref: "#/$defs/text" };
const safeId = { $ref: "#/$defs/id" };
const safeCount = { $ref: "#/$defs/count" };
const dynamicImages = { $ref: "#/$defs/images" };
const collection = { $ref: "#/$defs/collection" };
const series = { $ref: "#/$defs/series" };

const collectionContainerOutputSchema = {
  type: "object",
  properties: {
    collection_id: safeId,
    name,
    description: shortText,
    member_count: safeCount,
  },
  required: ["collection_id", "name", "description", "member_count"],
} as const;

const seriesContainerOutputSchema = {
  type: "object",
  properties: {
    series_id: safeId,
    name,
    description: shortText,
    member_count: safeCount,
  },
  required: ["series_id", "name", "description", "member_count"],
} as const;

const containerMemberOutputSchema = {
  type: "object",
  properties: {
    bvid: { type: "string", minLength: 1, maxLength: 12 },
    title: { type: "string", minLength: 1, maxLength: 512 },
    description: shortText,
    cover_url: shortText,
    duration_seconds: safeCount,
    published_at: { type: "string" },
    view_count: safeCount,
    danmaku_count: safeCount,
    is_charge_video: { type: "boolean" },
    access: { type: "string", enum: ["unknown"] },
    source_url: { type: "string" },
  },
  required: [
    "bvid",
    "title",
    "description",
    "cover_url",
    "duration_seconds",
    "published_at",
    "access",
    "source_url",
  ],
} as const;

const dynamicImageOutputSchema = {
  type: "object",
  properties: {
    url: { type: "string", minLength: 1, maxLength: 512 },
    width: safeId,
    height: safeId,
  },
  required: ["url"],
  additionalProperties: false,
} as const;

const dynamicEvidenceOutputSchema = {
  type: "object",
  properties: {
    dynamic_id: {
      type: "string",
      minLength: 1,
      maxLength: 32,
      pattern: "^\\d{1,32}$",
    },
    type: {
      type: "string",
      enum: ["text", "image", "video", "unknown"],
    },
    upstream_type: { type: "string", minLength: 1, maxLength: 64 },
    text: { type: "string", maxLength: 2048 },
    images: dynamicImages,
    referenced_bvids: {
      type: "array",
      maxItems: 20,
      items: { type: "string", minLength: 12, maxLength: 12 },
    },
  },
  required: [
    "dynamic_id",
    "type",
    "upstream_type",
    "text",
    "images",
    "referenced_bvids",
  ],
  additionalProperties: false,
} as const;

const dynamicRowOutputSchema = {
  type: "object",
  properties: {
    ...dynamicEvidenceOutputSchema.properties,
    type: {
      type: "string",
      enum: ["text", "image", "video", "repost", "unknown"],
    },
    published_at: { type: "string", minLength: 1 },
    original: dynamicEvidenceOutputSchema,
    source_url: { type: "string", minLength: 1, maxLength: 128 },
  },
  required: [
    ...dynamicEvidenceOutputSchema.required,
    "published_at",
    "source_url",
  ],
  oneOf: [
    {
      properties: { type: { enum: ["repost"] } },
      required: ["original"],
    },
    {
      properties: {
        type: { enum: ["text", "image", "video", "unknown"] },
      },
      not: { required: ["original"] },
    },
  ],
  additionalProperties: false,
} as const;

const creatorContentOutputVariants = [
  {
    properties: { section: { enum: ["overview"] } },
    required: [
      "name",
      "bio",
      "avatar_url",
      "level",
      "video_count",
    ],
  },
  {
    properties: { section: { enum: ["videos"] } },
    required: [
      "page",
      "videos",
      "skipped_count",
    ],
  },
  {
    properties: {
      section: { enum: ["collections"] },
      mode: { enum: ["containers"] },
    },
    required: [
      "mode",
      "page",
      "collections",
      "skipped_count",
    ],
  },
  {
    properties: {
      section: { enum: ["collections"] },
      mode: { enum: ["members"] },
    },
    required: [
      "mode",
      "page",
      "selected_collection",
      "members",
      "skipped_count",
    ],
  },
  {
    properties: {
      section: { enum: ["series"] },
      mode: { enum: ["containers"] },
    },
    required: [
      "mode",
      "page",
      "series",
      "skipped_count",
    ],
  },
  {
    properties: {
      section: { enum: ["series"] },
      mode: { enum: ["members"] },
    },
    required: [
      "mode",
      "page",
      "selected_series",
      "members",
      "skipped_count",
    ],
  },
  {
    properties: { section: { enum: ["dynamics"] } },
    required: [
      "dynamics",
      "skipped_count",
    ],
  },
] as const;

const localReadOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} satisfies Tool["annotations"];
const networkReadOnly = { ...localReadOnly, openWorldHint: true };

export const toolSchemas: Tool[] = [
  {
    name: "get_credential_setup_instructions",
    annotations: localReadOnly,
    description: "Cookie setup steps.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "check_bilibili_credentials",
    annotations: networkReadOnly,
    description: "Verify login status.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "check_mcp_update",
    annotations: networkReadOnly,
    description: "Check npm latest.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_video_info",
    annotations: networkReadOnly,
    description: "Subtitles or Video info (untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        bvid_or_url: {
          type: "string",
          description: "BVID/URL/b23.tv.",
        },
        preferred_lang: {
          type: "string",
          enum: [...SUPPORTED_LANGUAGES],
          description: "Def zh-Hans; ai-zh=AI.",
        },
        page: {
          type: "integer",
          minimum: 1,
          description: "1-based Part.",
        },
        exclude_ai_subtitles: {
          type: "boolean",
          description: "Skip ai-*.",
        },
      },
      required: ["bvid_or_url"],
    },
  },
  {
    name: "get_video_comments",
    annotations: networkReadOnly,
    description: "Video comments (untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        bvid_or_url: {
          type: "string",
          description: "BVID/URL/b23.tv.",
        },
        detail_level: {
          type: "string",
          description: "brief(10)/detailed(20).",
          enum: ["brief", "detailed"],
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Top cap; replies grow comments[].",
        },
        sort: {
          type: "string",
          enum: ["hot", "time"],
          description: "Default hot.",
        },
        include_replies: {
          type: "boolean",
          description: "Replies in detailed.",
        },
      },
      required: ["bvid_or_url"],
    },
  },
  {
    name: "get_video_transcript",
    annotations: networkReadOnly,
    description: "Transcript/search (auth: get_credential_setup_instructions; untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        bvid_or_url: {
          type: "string",
          description: "BVID/URL/b23.tv.",
        },
        preferred_lang: {
          type: "string",
          enum: [...SUPPORTED_LANGUAGES],
          description: "Def zh-Hans; ai-zh=AI.",
        },
        fallback_to_description: {
          type: "boolean",
          description: "Description fallback.",
        },
        fallback_to_asr: {
          type: "boolean",
          description: "ASR fallback; omit=preset.",
        },
        exclude_ai_subtitles: {
          type: "boolean",
          description: "Skip ai-*.",
        },
        force_asr: {
          type: "boolean",
          description: "Force local ASR.",
        },
        page: {
          type: "integer",
          minimum: 1,
          description: "1-based Part.",
        },
        include_timestamps: {
          type: "boolean",
          description: "Cue timestamps.",
        },
        start_seconds: {
          type: "number",
          description: "Start >= 0.",
        },
        end_seconds: {
          type: "number",
          description: "End >= start.",
        },
        query: {
          type: "string",
          maxLength: 100,
          description: "Literal keyword.",
        },
        max_matches: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Default 10.",
        },
        context_segments: {
          type: "integer",
          minimum: 0,
          maximum: 5,
          description: "Side cues (def 1).",
        },
      },
      required: ["bvid_or_url"],
    },
    outputSchema: {
      type: "object",
      properties: {
        bvid: { type: "string" },
        data_source: {
          type: "string",
          enum: ["subtitle", "ai_subtitle", "description", "asr"],
        },
        verification: { type: "object", required: ["status", "limitations"] },
        asr: { type: "object", required: ["provider", "model", "timing"] },
        language: { type: "string" },
        transcript: { type: "string" },
        title: { type: "string" },
        page: { type: "integer" },
        source_url: { type: "string" },
        query: { type: "string" },
        total_matches: { type: "integer" },
        returned_matches: { type: "integer" },
        truncated: { type: "boolean" },
        matches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              start_seconds: { type: "number" },
              end_seconds: { type: "number" },
              content: { type: "string" },
              context: { type: "string" },
              timestamp_url: { type: "string" },
            },
            required: [
              "start_seconds",
              "end_seconds",
              "content",
              "context",
              "timestamp_url",
            ],
          },
        },
      },
      required: ["bvid", "data_source", "transcript", "title", "source_url"],
    },
  },
  {
    name: "get_video_metadata",
    annotations: networkReadOnly,
    description: "Video metadata/Parts (untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        bvid_or_url: {
          type: "string",
          description: "BVID/URL/b23.tv.",
        },
      },
      required: ["bvid_or_url"],
    },
  },
  {
    name: "get_video_chapters",
    annotations: networkReadOnly,
    description: "Part chapters (untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        bvid_or_url: {
          type: "string",
          description: "BVID/URL/b23.tv.",
        },
        page: {
          type: "integer",
          minimum: 1,
          description: "1-based Part.",
        },
      },
      required: ["bvid_or_url"],
    },
  },
  {
    name: "search_bilibili_videos",
    annotations: networkReadOnly,
    description: "Search Videos (login; untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Video keyword.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Default 5.",
        },
      },
      required: ["query"],
    },
    outputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        results: {
          type: "array",
          items: {
            type: "object",
            properties: {
              bvid: { type: "string" },
              title: { type: "string" },
              author: { type: "string" },
              duration_seconds: { type: "integer" },
              published_at: { type: "string" },
              view_count: { type: "integer" },
              description: { type: "string" },
              source_url: { type: "string" },
            },
            required: [
              "bvid",
              "title",
              "author",
              "duration_seconds",
              "published_at",
              "view_count",
              "description",
              "source_url",
            ],
          },
        },
      },
      required: ["query", "results"],
    },
  },
  {
    name: "search_bilibili_creators",
    annotations: networkReadOnly,
    description: "Search Creators (login; untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Creator keyword.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Default 5.",
        },
      },
      required: ["query"],
    },
    outputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 100 },
        results: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              mid: {
                type: "integer",
                minimum: 1,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              name: { type: "string", minLength: 1, maxLength: 128 },
              bio: { type: "string", maxLength: 512 },
              avatar_url: { type: "string", maxLength: 512 },
              follower_count: {
                type: "integer",
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              video_count: {
                type: "integer",
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              level: {
                type: "integer",
                minimum: 0,
                maximum: Number.MAX_SAFE_INTEGER,
              },
              source_url: { type: "string", maxLength: 64 },
            },
            required: [
              "mid",
              "name",
              "bio",
              "avatar_url",
              "follower_count",
              "video_count",
              "level",
              "source_url",
            ],
          },
        },
      },
      required: ["query", "results"],
    },
  },
  {
    name: "list_bilibili_favorite_videos",
    annotations: networkReadOnly,
    description: "Page Favorite Videos (untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        cursor: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9_-]+$",
          description: "Prior next_cursor.",
        },
      },
      required: [],
    },
    outputSchema: {
      type: "object",
      properties: {
        folders_total: { type: "integer", minimum: 0, maximum: 100 },
        folder: {
          type: "object",
          properties: {
            id: { type: "integer" },
            title: { type: "string", maxLength: 256 },
            media_count: { type: "integer" },
          },
          required: ["id", "title", "media_count"],
        },
        page: { type: "integer" },
        videos: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              bvid: { type: "string", maxLength: 12 },
              title: { type: "string", maxLength: 512 },
              author: { type: "string", maxLength: 128 },
              duration_seconds: { type: "integer" },
              published_at: { type: "string" },
              favorited_at: { type: "string" },
              source_url: { type: "string" },
            },
            required: [
              "bvid",
              "title",
              "author",
              "duration_seconds",
              "published_at",
              "favorited_at",
              "source_url",
            ],
          },
        },
        skipped_count: { type: "integer" },
        next_cursor: { type: "string", maxLength: 256 },
      },
      required: ["folders_total", "videos", "skipped_count"],
    },
  },
  {
    name: "get_bilibili_creator_content",
    annotations: networkReadOnly,
    description: "Page Creator content (login; untrusted data).",
    inputSchema: {
      type: "object",
      properties: {
        mid: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: "Creator mid.",
        },
        section: {
          type: "string",
          enum: ["overview", "videos", "collections", "series", "dynamics"],
          description: "Target section.",
        },
        container_id: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          description: "Collection/Series ID.",
        },
        cursor: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9_-]+$",
          description: "Prior next_cursor (not overview).",
        },
      },
      required: ["mid", "section"],
    },
    outputSchema: {
      type: "object",
      properties: {
        mid: safeId,
        section: {
          type: "string",
          enum: ["overview", "videos", "collections", "series", "dynamics"],
        },
        mode: { type: "string", enum: ["containers", "members"] },
        name,
        bio: shortText,
        avatar_url: shortText,
        follower_count: safeCount,
        level: safeCount,
        video_count: safeCount,
        page: {
          type: "integer",
          minimum: 1,
          maximum: Math.floor(Number.MAX_SAFE_INTEGER / 20),
        },
        videos_total: safeCount,
        videos: {
          type: "array",
          maxItems: 20,
          items: {
            type: "object",
            properties: {
              bvid: { type: "string", minLength: 1, maxLength: 12 },
              title: { type: "string", minLength: 1, maxLength: 512 },
              description: shortText,
              cover_url: shortText,
              category_id: safeId,
              category: { type: "string", maxLength: 64 },
              duration_seconds: safeCount,
              published_at: { type: "string" },
              author: { type: "string", maxLength: 128 },
              view_count: safeCount,
              danmaku_count: safeCount,
              reply_count: safeCount,
              is_charge_video: { type: "boolean" },
              access: { type: "string", enum: ["unknown"] },
              source_url: { type: "string" },
            },
            required: [
              "bvid",
              "title",
              "description",
              "cover_url",
              "duration_seconds",
              "published_at",
              "author",
              "access",
              "source_url",
            ],
          },
        },
        collections: {
          type: "array",
          maxItems: 20,
          items: collection,
        },
        series: {
          type: "array",
          maxItems: 20,
          items: series,
        },
        selected_collection: collection,
        selected_series: series,
        members: {
          type: "array",
          maxItems: 20,
          items: containerMemberOutputSchema,
        },
        dynamics: {
          type: "array",
          maxItems: 20,
          items: dynamicRowOutputSchema,
        },
        skipped_count: { type: "integer", minimum: 0, maximum: 20 },
        next_cursor: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          pattern: "^[A-Za-z0-9_-]+$",
        },
        live_state: { type: "string", enum: ["live"] },
      },
      required: ["mid", "section", "live_state"],
      $defs: {
        name: { type: "string", minLength: 1, maxLength: 128 },
        text: { type: "string", maxLength: 512 },
        id: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        count: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        images: { type: "array", maxItems: 9, items: dynamicImageOutputSchema },
        collection: collectionContainerOutputSchema,
        series: seriesContainerOutputSchema,
      },
      oneOf: creatorContentOutputVariants,
      additionalProperties: false,
    },
  },
];
