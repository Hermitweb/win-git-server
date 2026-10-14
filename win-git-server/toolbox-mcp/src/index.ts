// toolbox-mcp-server — 通用工具箱：联网搜索 + 网页正文 + 本地文件
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import fs from "node:fs";
import path from "node:path";

const TAVILY_KEY = process.env.TAVILY_API_KEY || "";
if (!TAVILY_KEY) {
  console.error("[toolbox-mcp] 警告：未设置 TAVILY_API_KEY，web_search 不可用");
}

const server = new McpServer({ name: "toolbox-mcp", version: "1.0.0" });

const OK = (data: unknown) => ({
  content: [{ type: "text" as const, text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }]
});
const ERR = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }]
});

// ============ 联网搜索（Tavily） ============
server.tool(
  "web_search",
  "联网搜索，返回相关链接和摘要。适合查文档、报错、技术方案、最新信息。",
  {
    query: z.string().describe("搜索关键词，用中文或英文均可"),
    max_results: z.number().default(5).describe("返回条数，1-10")
  },
  async ({ query, max_results }) => {
    try {
      if (!TAVILY_KEY) throw new Error("未配置 TAVILY_API_KEY");
      const res = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: TAVILY_KEY,
          query,
          max_results,
          include_answer: true
        })
      });
      const data: any = await res.json();
      const out = {
        answer: data.answer || "",
        results: (data.results || []).map((r: any) => ({
          title: r.title, url: r.url, content: r.content
        }))
      };
      return OK(out);
    } catch (e) { return ERR(e); }
  }
);

// ============ 抓取网页正文 ============
server.tool(
  "fetch_url",
  "抓取指定 URL 的正文内容（自动去广告/导航，只留主体文章）。适合读文档、博客、issue 讨论。",
  {
    url: z.string().url().describe("要抓取的完整 URL"),
    max_chars: z.number().default(8000).describe("正文最大字符数，默认 8000")
  },
  async ({ url, max_chars }) => {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 WinGitServer-Bot/1.0" },
        redirect: "follow"
      });
      const html = await res.text();
      const dom = new JSDOM(html, { url });
      const reader = new Readability(dom.window.document);
      const article = reader.parse();
      if (!article) throw new Error("无法提取正文（可能是 JS 渲染页或非文章页）");
      const text = (article.textContent || "").slice(0, max_chars);
      return OK({ title: article.title, url, text });
    } catch (e) { return ERR(e); }
  }
);

// ============ 读本地文件 ============
const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".json", ".jsonc", ".yaml", ".yml", ".toml",
  ".js", ".ts", ".jsx", ".tsx", ".vue", ".py", ".java", ".go", ".rs", ".c", ".h", ".cpp",
  ".cs", ".php", ".rb", ".swift", ".kt", ".sql", ".sh", ".bat", ".ps1",
  ".html", ".css", ".scss", ".less", ".xml", ".svg", ".ini", ".conf", ".env", ".gitignore"
]);

server.tool(
  "read_local_file",
  "读取本地文本文件内容（代码、Markdown、配置、日志等）。二进制文件不支持。",
  {
    path: z.string().describe("文件绝对路径"),
    max_bytes: z.number().default(100_000).describe("最大读取字节数")
  },
  async ({ path: p, max_bytes }) => {
    try {
      const ext = path.extname(p).toLowerCase();
      if (TEXT_EXT.has(ext) === false && ![""].includes(ext)) {
        return ERR(`不支持的文件类型: ${ext}。仅支持代码/文本/配置类文件`);
      }
      const stat = fs.statSync(p);
      if (stat.size > max_bytes) throw new Error(`文件过大 (${stat.size} bytes)，超过 ${max_bytes} 限制`);
      const content = fs.readFileSync(p, "utf-8");
      return OK({ path: p, size: stat.size, content });
    } catch (e) { return ERR(e); }
  }
);

// ============ 列本地目录 ============
server.tool(
  "list_local_dir",
  "列出本地目录下的文件和子目录（仅一层）。",
  {
    path: z.string().describe("目录绝对路径"),
    show_hidden: z.boolean().default(false)
  },
  async ({ path: p, show_hidden }) => {
    try {
      const entries = fs.readdirSync(p, { withFileTypes: true });
      const out = entries
        .filter(e => show_hidden || !e.name.startsWith("."))
        .map(e => ({
          name: e.name,
          type: e.isDirectory() ? "dir" : "file",
          size: e.isFile() ? fs.statSync(path.join(p, e.name)).size : undefined
        }));
      return OK({ path: p, entries: out });
    } catch (e) { return ERR(e); }
  }
);

// ============ 启动 ============
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[toolbox-mcp] started");
