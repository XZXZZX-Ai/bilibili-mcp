import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { beforeAll, describe, expect, it } from "vitest";

import { getMcpHandler } from "./helpers/mcp.js";

function getListToolsResult() {
  const fakeRequest = {
    method: "tools/list",
    jsonrpc: "2.0" as const,
    id: 1,
  };
  const handler = getMcpHandler<
    typeof fakeRequest,
    {
      tools: Array<{
        name: string;
        inputSchema: Record<string, unknown>;
        outputSchema?: Record<string, unknown>;
      }>;
    }
  >("tools/list");

  return handler(fakeRequest);
}

let toolsResult: Awaited<ReturnType<typeof getListToolsResult>>;

describe("MCP tool list baseline", () => {
  beforeAll(async () => {
    toolsResult = await getListToolsResult();
  });
  it("exposes all 12 tools", () => {
    const names = toolsResult.tools.map((t) => t.name);
    expect(names).toHaveLength(12);
    expect(names).toContain("get_credential_setup_instructions");
    expect(names).toContain("check_bilibili_credentials");
    expect(names).toContain("check_mcp_update");
    expect(names).toContain("get_video_info");
    expect(names).toContain("get_video_comments");
    expect(names).toContain("get_video_transcript");
    expect(names).toContain("get_video_metadata");
    expect(names).toContain("get_video_chapters");
    expect(names).toContain("search_bilibili_videos");
    expect(names).toContain("search_bilibili_creators");
    expect(names).toContain("list_bilibili_favorite_videos");
    expect(names).toContain("get_bilibili_creator_content");
  });

  it("keeps the public tool order stable", () => {
    expect(toolsResult.tools.map((tool) => tool.name)).toEqual([
      "get_credential_setup_instructions",
      "check_bilibili_credentials",
      "check_mcp_update",
      "get_video_info",
      "get_video_comments",
      "get_video_transcript",
      "get_video_metadata",
      "get_video_chapters",
      "search_bilibili_videos",
      "search_bilibili_creators",
      "list_bilibili_favorite_videos",
      "get_bilibili_creator_content",
    ]);
  });

  it("keeps all public tool required fields stable", () => {
    const requiredByTool = Object.fromEntries(
      toolsResult.tools.map((tool) => [
        tool.name,
        tool.inputSchema.required ?? [],
      ]),
    );

    expect(requiredByTool).toEqual({
      get_credential_setup_instructions: [],
      check_bilibili_credentials: [],
      check_mcp_update: [],
      get_video_info: ["bvid_or_url"],
      get_video_comments: ["bvid_or_url"],
      get_video_transcript: ["bvid_or_url"],
      get_video_metadata: ["bvid_or_url"],
      get_video_chapters: ["bvid_or_url"],
      search_bilibili_videos: ["query"],
      search_bilibili_creators: ["query"],
      list_bilibili_favorite_videos: [],
      get_bilibili_creator_content: ["mid", "section"],
    });
  });

  describe("get_video_info schema", () => {
    let schema: { name: string; inputSchema: Record<string, unknown> };

    it("is registered", () => {
      schema = toolsResult.tools.find((t) => t.name === "get_video_info")!;
      expect(schema).toBeDefined();
    });

    it("requires bvid_or_url", () => {
      schema = toolsResult.tools.find((t) => t.name === "get_video_info")!;
      expect(schema.inputSchema.required).toContain("bvid_or_url");
    });

    it("publishes the supported preferred_lang values including ai-zh", () => {
      schema = toolsResult.tools.find((t) => t.name === "get_video_info")!;
      const prop = schema.inputSchema.properties.preferred_lang as {
        type?: string;
        enum?: string[];
        description?: string;
      };

      expect(prop).toMatchObject({
        type: "string",
        enum: ["zh-Hans", "zh-CN", "zh-Hant", "en", "ja", "ko", "ai-zh"],
      });
      expect(prop.description).toContain("ai-zh");
      expect(prop.description).toContain("未知值会被拒绝");
      expect(prop.description).toContain("unsupported values are rejected");
    });

    it("accepts optional page with integer type and minimum 1", () => {
      schema = toolsResult.tools.find((t) => t.name === "get_video_info")!;
      const prop = schema.inputSchema.properties.page as { type?: string; minimum?: number };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("integer");
      expect(prop.minimum).toBe(1);
    });

    it("accepts optional exclude_ai_subtitles (boolean, default-off)", () => {
      schema = toolsResult.tools.find((t) => t.name === "get_video_info")!;
      const prop = schema.inputSchema.properties
        .exclude_ai_subtitles as { type?: string; description?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
      expect(prop.description).toContain("ai");
    });
  });

  describe("get_video_comments schema", () => {
    let schema: { name: string; inputSchema: Record<string, unknown> };

    it("is registered", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      expect(schema).toBeDefined();
    });

    it("requires bvid_or_url", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      expect(schema.inputSchema.required).toContain("bvid_or_url");
    });

    it("accepts optional detail_level", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      expect(schema.inputSchema.properties).toHaveProperty("detail_level");
    });

    it("restricts detail_level to brief and detailed", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      const prop = schema.inputSchema.properties
        .detail_level as { enum?: string[] };
      expect(prop.enum).toEqual(["brief", "detailed"]);
    });

    it("defines limit as a 1-50 main-comment count and documents reply expansion", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      const prop = schema.inputSchema.properties.limit as {
        type?: string;
        minimum?: number;
        maximum?: number;
        description?: string;
      };

      expect(prop).toMatchObject({
        type: "integer",
        minimum: 1,
        maximum: 50,
      });
      expect(prop.description).toContain("主评论");
      expect(prop.description).toContain("main-comment");
      expect(prop.description).toContain("comments[]");
      expect(prop.description).toContain("超过 limit");
    });

    it("accepts optional sort with enum hot/time", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      const prop = schema.inputSchema.properties.sort as { enum?: string[] };
      expect(prop).toBeDefined();
      expect(prop.enum).toEqual(["hot", "time"]);
    });

    it("accepts optional include_replies (boolean)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_comments",
      )!;
      const prop = schema.inputSchema.properties
        .include_replies as { type?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
    });
  });

  describe("get_video_transcript schema", () => {
    let schema: {
      name: string;
      inputSchema: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
    };

    it("is registered", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      expect(schema).toBeDefined();
    });

    it("requires bvid_or_url", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      expect(schema.inputSchema.required).toContain("bvid_or_url");
    });

    it("publishes the supported preferred_lang values including ai-zh", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const prop = schema.inputSchema.properties.preferred_lang as {
        type?: string;
        enum?: string[];
        description?: string;
      };

      expect(prop).toMatchObject({
        type: "string",
        enum: ["zh-Hans", "zh-CN", "zh-Hant", "en", "ja", "ko", "ai-zh"],
      });
      expect(prop.description).toContain("ai-zh");
      expect(prop.description).toContain("未知值会被拒绝");
      expect(prop.description).toContain("unsupported values are rejected");
    });

    it("accepts optional fallback_to_description (boolean)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const prop = schema.inputSchema.properties
        .fallback_to_description as { type?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
    });

    it("accepts optional fallback_to_asr (boolean, default-off contract)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const prop = schema.inputSchema.properties
        .fallback_to_asr as { type?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
    });

    it("accepts optional exclude_ai_subtitles (boolean, default-off)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const prop = schema.inputSchema.properties
        .exclude_ai_subtitles as { type?: string; description?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
      expect(prop.description).toContain("ai");
    });

    it("accepts optional force_asr (boolean, default-off)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const prop = schema.inputSchema.properties
        .force_asr as { type?: string; description?: string };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("boolean");
      expect(prop.description).toContain("ASR");
    });

    it("accepts optional page (integer, min 1), include_timestamps, start_seconds, end_seconds", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const pageProp = schema.inputSchema.properties.page as { type?: string; minimum?: number };
      expect(pageProp).toBeDefined();
      expect(pageProp.type).toBe("integer");
      expect(pageProp.minimum).toBe(1);
      expect(schema.inputSchema.properties).toHaveProperty("include_timestamps");
      expect(schema.inputSchema.properties).toHaveProperty("start_seconds");
      expect(schema.inputSchema.properties).toHaveProperty("end_seconds");
    });

    it("accepts optional query (string), max_matches (integer 1-20), context_segments (integer 0-5)", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;
      const queryProp = schema.inputSchema.properties.query as {
        type?: string;
        maxLength?: number;
      };
      expect(queryProp).toBeDefined();
      expect(queryProp.type).toBe("string");
      expect(queryProp.maxLength).toBe(100);

      const mmProp = schema.inputSchema.properties.max_matches as {
        type?: string;
        minimum?: number;
        maximum?: number;
      };
      expect(mmProp).toBeDefined();
      expect(mmProp.type).toBe("integer");
      expect(mmProp.minimum).toBe(1);
      expect(mmProp.maximum).toBe(20);

      const csProp = schema.inputSchema.properties.context_segments as {
        type?: string;
        minimum?: number;
        maximum?: number;
      };
      expect(csProp).toBeDefined();
      expect(csProp.type).toBe("integer");
      expect(csProp.minimum).toBe(0);
      expect(csProp.maximum).toBe(5);
    });

    it("declares the complete structured transcript output", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      )!;

      expect(schema.outputSchema).toEqual({
        type: "object",
        properties: {
          bvid: { type: "string" },
          data_source: {
            type: "string",
            enum: ["subtitle", "ai_subtitle", "description", "asr"],
          },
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
      });
    });
  });

  describe("credential helper tools", () => {
    it("registers get_credential_setup_instructions with no required input", () => {
      const schema = toolsResult.tools.find(
        (t) => t.name === "get_credential_setup_instructions",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema.required ?? []).toEqual([]);
    });

    it("registers check_bilibili_credentials with no required input", () => {
      const schema = toolsResult.tools.find(
        (t) => t.name === "check_bilibili_credentials",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema.required ?? []).toEqual([]);
    });

    it("registers check_mcp_update with no required input", () => {
      const schema = toolsResult.tools.find(
        (t) => t.name === "check_mcp_update",
      )!;

      expect(schema).toBeDefined();
      expect(schema.description).toContain("npm latest");
      expect(schema.inputSchema.required ?? []).toEqual([]);
    });

    it("points transcript users to credential setup instructions", () => {
      const schema = toolsResult.tools.find(
        (t) => t.name === "get_video_transcript",
      ) as { description?: string };

      expect(schema.description).toContain(
        "get_credential_setup_instructions",
      );
    });

    it("warns on every Bilibili text tool that returned text is untrusted", () => {
      const textTools = [
        "get_video_info",
        "get_video_comments",
        "get_video_transcript",
        "get_video_metadata",
        "get_video_chapters",
        "search_bilibili_videos",
        "search_bilibili_creators",
        "list_bilibili_favorite_videos",
        "get_bilibili_creator_content",
      ];
      for (const name of textTools) {
        const schema = toolsResult.tools.find(
          (t) => t.name === name,
        ) as { description?: string };
        expect(schema.description, name).toContain("untrusted data");
      }
    });
  });

  describe("get_video_metadata schema", () => {
    let schema: { name: string; inputSchema: Record<string, unknown> };

    it("is registered", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_metadata",
      )!;
      expect(schema).toBeDefined();
    });

    it("requires bvid_or_url", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_metadata",
      )!;
      expect(schema.inputSchema.required).toContain("bvid_or_url");
    });
  });

  describe("get_video_chapters schema", () => {
    let schema: { name: string; inputSchema: Record<string, unknown> };

    it("is registered as the 8th tool", () => {
      const names = toolsResult.tools.map((t) => t.name);
      expect(names).toContain("get_video_chapters");
      expect(names[7]).toBe("get_video_chapters");
    });

    it("requires bvid_or_url", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_chapters",
      )!;
      expect(schema).toBeDefined();
      expect(schema.inputSchema.required).toContain("bvid_or_url");
    });

    it("accepts optional page with integer type and minimum 1", () => {
      schema = toolsResult.tools.find(
        (t) => t.name === "get_video_chapters",
      )!;
      const prop = schema.inputSchema.properties.page as { type?: string; minimum?: number };
      expect(prop).toBeDefined();
      expect(prop.type).toBe("integer");
      expect(prop.minimum).toBe(1);
    });
  });

  describe("search_bilibili_videos schema", () => {
    it("declares the exact bounded input and structured candidate output", () => {
      const schema = toolsResult.tools.find(
        (tool) => tool.name === "search_bilibili_videos",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema).toEqual({
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description:
              "Bilibili 视频搜索关键词。trim 后必须非空，最多 100 字符。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "可选，候选视频数量。默认 5，最大 10。",
          },
        },
        required: ["query"],
      });
      expect(schema.outputSchema).toEqual({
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
      });
    });
  });

  describe("search_bilibili_creators schema", () => {
    it("declares the exact bounded input and structured creator candidate output", () => {
      const schema = toolsResult.tools.find(
        (tool) => tool.name === "search_bilibili_creators",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema).toEqual({
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description:
              "Bilibili 创作者搜索关键词。trim 后必须非空，最多 100 字符。",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "可选，候选 Creator 数量。默认 5，最大 10。",
          },
        },
        required: ["query"],
      });
      expect(schema.outputSchema).toEqual({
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
      });
    });

    it("is registered as the 10th tool", () => {
      const names = toolsResult.tools.map((t) => t.name);
      expect(names[9]).toBe("search_bilibili_creators");
    });
  });

  describe("list_bilibili_favorite_videos schema", () => {
    it("declares the bounded cursor input and structured favorites output", () => {
      const schema = toolsResult.tools.find(
        (tool) => tool.name === "list_bilibili_favorite_videos",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema).toEqual({
        type: "object",
        properties: {
          cursor: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            pattern: "^[A-Za-z0-9_-]+$",
            description:
              "Opaque continuation token returned by a previous successful call. Omit on the first call. The token encodes only a versioned Folder ID and page number; it never contains credentials, account IDs, Folder titles, or Video data.",
          },
        },
        required: [],
      });
      expect(schema.outputSchema).toEqual({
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
      });
    });

    it("is registered as the 11th tool", () => {
      const names = toolsResult.tools.map((t) => t.name);
      expect(names[10]).toBe("list_bilibili_favorite_videos");
    });
  });

  describe("get_bilibili_creator_content schema", () => {
    it("declares the exact bounded Creator section and container input", () => {
      const schema = toolsResult.tools.find(
        (tool) => tool.name === "get_bilibili_creator_content",
      )!;

      expect(schema).toBeDefined();
      expect(schema.inputSchema).toEqual({
        type: "object",
        properties: {
          mid: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
            description:
              "Bilibili Creator 数字 mid（正整数安全整数），如 2088259175。",
          },
          section: {
            type: "string",
            enum: ["overview", "videos", "collections", "series", "dynamics"],
            description:
              "要读取的内容段：overview 返回档案；videos 返回视频目录；collections 与 series 返回容器或成员；dynamics 返回一页动态证据。",
          },
          container_id: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
            description:
              "可选，仅用于 collections 或 series：选择一个上游容器并读取其视频成员。省略时列出该段的容器。",
          },
          cursor: {
            type: "string",
            minLength: 1,
            maxLength: 256,
            pattern: "^[A-Za-z0-9_-]+$",
            description:
              "Opaque continuation token returned by a previous successful paged call. Omit on the first call; never pass a cursor for overview. It binds Creator and section plus a page/container or Dynamic offset; it never contains credentials or response data.",
          },
        },
        required: ["mid", "section"],
      });
    });

    it("declares the section-specific structured output contract", () => {
      const schema = toolsResult.tools.find(
        (tool) => tool.name === "get_bilibili_creator_content",
      )!;
      const collectionContainerSchema = {
        type: "object",
        properties: {
          collection_id: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          name: { type: "string", minLength: 1, maxLength: 128 },
          description: { type: "string", maxLength: 512 },
          member_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
        },
        required: ["collection_id", "name", "description", "member_count"],
      };
      const seriesContainerSchema = {
        type: "object",
        properties: {
          series_id: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          name: { type: "string", minLength: 1, maxLength: 128 },
          description: { type: "string", maxLength: 512 },
          member_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
        },
        required: ["series_id", "name", "description", "member_count"],
      };
      const memberSchema = {
        type: "object",
        properties: {
          bvid: { type: "string", minLength: 1, maxLength: 12 },
          title: { type: "string", minLength: 1, maxLength: 512 },
          description: { type: "string", maxLength: 512 },
          cover_url: { type: "string", maxLength: 512 },
          duration_seconds: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          published_at: { type: "string" },
          view_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          danmaku_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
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
      };
      const dynamicImageSchema = {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, maxLength: 512 },
          width: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          height: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          },
        },
        required: ["url"],
        additionalProperties: false,
      };
      const dynamicEvidenceSchema = {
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
          images: {
            type: "array",
            maxItems: 9,
            items: dynamicImageSchema,
          },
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
      };
      const dynamicRowSchema = {
        type: "object",
        properties: {
          ...dynamicEvidenceSchema.properties,
          type: {
            type: "string",
            enum: ["text", "image", "video", "repost", "unknown"],
          },
          published_at: { type: "string", minLength: 1 },
          original: dynamicEvidenceSchema,
          source_url: { type: "string", minLength: 1, maxLength: 128 },
        },
        required: [
          ...dynamicEvidenceSchema.required,
          "published_at",
          "source_url",
        ],
        oneOf: [
          {
            properties: { type: { enum: ["repost"] } },
          },
          {
            properties: {
              type: { enum: ["text", "image", "video", "unknown"] },
            },
            not: { required: ["original"] },
          },
        ],
        additionalProperties: false,
      };

      expect(schema.outputSchema).toEqual({
        type: "object",
        properties: {
          mid: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          section: {
            type: "string",
            enum: ["overview", "videos", "collections", "series", "dynamics"],
          },
          mode: { type: "string", enum: ["containers", "members"] },
          name: { type: "string", minLength: 1, maxLength: 128 },
          bio: { type: "string", maxLength: 512 },
          avatar_url: { type: "string", maxLength: 512 },
          follower_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          level: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          video_count: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          page: {
            type: "integer",
            minimum: 1,
            maximum: Math.floor(Number.MAX_SAFE_INTEGER / 20),
          },
          videos_total: {
            type: "integer",
            minimum: 0,
            maximum: Number.MAX_SAFE_INTEGER,
          },
          videos: {
            type: "array",
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                bvid: { type: "string", minLength: 1, maxLength: 12 },
                title: { type: "string", minLength: 1, maxLength: 512 },
                description: { type: "string", maxLength: 512 },
                cover_url: { type: "string", maxLength: 512 },
                category_id: {
                  type: "integer",
                  minimum: 1,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
                category: { type: "string", maxLength: 64 },
                duration_seconds: {
                  type: "integer",
                  minimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
                published_at: { type: "string" },
                author: { type: "string", maxLength: 128 },
                view_count: {
                  type: "integer",
                  minimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
                danmaku_count: {
                  type: "integer",
                  minimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
                reply_count: {
                  type: "integer",
                  minimum: 0,
                  maximum: Number.MAX_SAFE_INTEGER,
                },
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
            items: collectionContainerSchema,
          },
          series: {
            type: "array",
            maxItems: 20,
            items: seriesContainerSchema,
          },
          selected_collection: collectionContainerSchema,
          selected_series: seriesContainerSchema,
          members: {
            type: "array",
            maxItems: 20,
            items: memberSchema,
          },
          dynamics: {
            type: "array",
            maxItems: 20,
            items: dynamicRowSchema,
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
        oneOf: expect.any(Array),
        additionalProperties: false,
      });

      const variants = (schema.outputSchema as Record<string, unknown>)
        .oneOf as Array<{
        properties: Record<string, { enum: string[] }>;
        required: string[];
        not: { anyOf: Array<{ required: string[] }> };
      }>;
      expect(
        variants.map((variant) => ({
          section: variant.properties.section.enum[0],
          mode: variant.properties.mode?.enum[0],
          required: variant.required,
          forbidden: variant.not.anyOf.map((rule) => rule.required[0]),
        })),
      ).toEqual([
        {
          section: "overview",
          mode: undefined,
          required: [
            "mid",
            "section",
            "name",
            "bio",
            "avatar_url",
            "level",
            "video_count",
            "live_state",
          ],
          forbidden: [
            "mode",
            "page",
            "videos_total",
            "videos",
            "collections",
            "series",
            "selected_collection",
            "selected_series",
            "members",
            "dynamics",
            "skipped_count",
            "next_cursor",
          ],
        },
        {
          section: "videos",
          mode: undefined,
          required: [
            "mid",
            "section",
            "page",
            "videos",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "mode",
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "collections",
            "series",
            "selected_collection",
            "selected_series",
            "members",
            "dynamics",
          ],
        },
        {
          section: "collections",
          mode: "containers",
          required: [
            "mid",
            "section",
            "mode",
            "page",
            "collections",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "videos_total",
            "videos",
            "series",
            "selected_collection",
            "selected_series",
            "members",
            "dynamics",
          ],
        },
        {
          section: "collections",
          mode: "members",
          required: [
            "mid",
            "section",
            "mode",
            "page",
            "selected_collection",
            "members",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "videos_total",
            "videos",
            "collections",
            "series",
            "selected_series",
            "dynamics",
          ],
        },
        {
          section: "series",
          mode: "containers",
          required: [
            "mid",
            "section",
            "mode",
            "page",
            "series",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "videos_total",
            "videos",
            "collections",
            "selected_collection",
            "selected_series",
            "members",
            "dynamics",
          ],
        },
        {
          section: "series",
          mode: "members",
          required: [
            "mid",
            "section",
            "mode",
            "page",
            "selected_series",
            "members",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "videos_total",
            "videos",
            "collections",
            "series",
            "selected_collection",
            "dynamics",
          ],
        },
        {
          section: "dynamics",
          mode: undefined,
          required: [
            "mid",
            "section",
            "dynamics",
            "skipped_count",
            "live_state",
          ],
          forbidden: [
            "mode",
            "name",
            "bio",
            "avatar_url",
            "follower_count",
            "level",
            "video_count",
            "page",
            "videos_total",
            "videos",
            "collections",
            "series",
            "selected_collection",
            "selected_series",
            "members",
          ],
        },
      ]);
    });

    it("validates normal reposts, deleted-original reposts, and rejects original on non-repost rows", () => {
      const schema = toolsResult.tools.find(
        (t) => t.name === "get_bilibili_creator_content",
      )!;
      const validator = new AjvJsonSchemaValidator().getValidator(
        schema.outputSchema as Parameters<AjvJsonSchemaValidator["getValidator"]>[0],
      );
      const baseOriginal = {
        dynamic_id: "100001",
        type: "text",
        upstream_type: "DYNAMIC_TYPE_WORD",
        text: "Original post",
        images: [],
        referenced_bvids: [],
      };
      const makeDynamicsPage = (row: Record<string, unknown>) => ({
        mid: 2_088_259_175,
        section: "dynamics",
        dynamics: [row],
        skipped_count: 0,
        live_state: "live",
      });

      // 正常转发动态（带 original）应通过 outputSchema 校验
      expect(
        validator(
          makeDynamicsPage({
            dynamic_id: "200001",
            type: "repost",
            upstream_type: "DYNAMIC_TYPE_FORWARD",
            text: "转发评论",
            images: [],
            referenced_bvids: [],
            published_at: "2026-07-30T10:00:00.000Z",
            original: baseOriginal,
            source_url: "https://www.bilibili.com/opus/200001",
          }),
        ).valid,
      ).toBe(true);

      // 原动态已删除的转发动态（省略 original）应通过 outputSchema 校验
      expect(
        validator(
          makeDynamicsPage({
            dynamic_id: "200002",
            type: "repost",
            upstream_type: "DYNAMIC_TYPE_FORWARD",
            text: "转发一条已失效原动态",
            images: [],
            referenced_bvids: [],
            published_at: "2026-07-30T10:00:00.000Z",
            source_url: "https://www.bilibili.com/opus/200002",
          }),
        ).valid,
      ).toBe(true);

      // 普通非转发动态（无 original）应通过校验
      expect(
        validator(
          makeDynamicsPage({
            dynamic_id: "200003",
            type: "text",
            upstream_type: "DYNAMIC_TYPE_WORD",
            text: "普通文字动态",
            images: [],
            referenced_bvids: [],
            published_at: "2026-07-30T10:00:00.000Z",
            source_url: "https://www.bilibili.com/opus/200003",
          }),
        ).valid,
      ).toBe(true);

      // 任意非转发动态携带 original 仍应校验失败
      for (const nonRepostType of ["text", "image", "video", "unknown"] as const) {
        expect(
          validator(
            makeDynamicsPage({
              dynamic_id: "200004",
              type: nonRepostType,
              upstream_type: "DYNAMIC_TYPE_WORD",
              text: "不合法的非转发带 original",
              images: [],
              referenced_bvids: [],
              published_at: "2026-07-30T10:00:00.000Z",
              original: baseOriginal,
              source_url: "https://www.bilibili.com/opus/200004",
            }),
          ).valid,
        ).toBe(false);
      }

      // 转发动态携带畸形或 null original 仍应校验失败
      for (const badOriginal of [{ dynamic_id: "bad-id" }, null]) {
        expect(
          validator(
            makeDynamicsPage({
              dynamic_id: "200005",
              type: "repost",
              upstream_type: "DYNAMIC_TYPE_FORWARD",
              text: "畸形 original",
              images: [],
              referenced_bvids: [],
              published_at: "2026-07-30T10:00:00.000Z",
              original: badOriginal,
              source_url: "https://www.bilibili.com/opus/200005",
            }),
          ).valid,
        ).toBe(false);
      }
    });

    it("is registered as the 12th tool", () => {
      const names = toolsResult.tools.map((t) => t.name);
      expect(names[11]).toBe("get_bilibili_creator_content");
    });
  });
});
