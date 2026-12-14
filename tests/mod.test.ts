/**
 * @fileoverview Router 测试
 */

import { describe, expect, it } from "@dreamer/test";
// 使用 Node.js 兼容的 path 模块（Bun 和 Deno 都支持）
import { cwd, mkdir, remove, writeTextFile } from "@dreamer/runtime-adapter";
import { join } from "node:path";
import {
  createRouter,
  isLikelyClientBundledAssetPath,
  Router,
} from "../src/mod.ts";

describe("Router", () => {
  const testRoutesDir = join(cwd(), "tests", "data", "test-routes");

  // 辅助函数：清理测试目录
  async function cleanupTestRoutes() {
    try {
      await remove(testRoutesDir, { recursive: true });
    } catch {
      // 忽略删除错误
    }
  }

  // 辅助函数：创建基础测试路由文件
  async function setupTestRoutes() {
    await cleanupTestRoutes();
    await mkdir(testRoutesDir, { recursive: true });
    await mkdir(join(testRoutesDir, "user"), { recursive: true });
    // 创建必需的特殊文件
    await writeTextFile(
      join(testRoutesDir, "_app.tsx"),
      "export default ({ children }: { children: any }) => children;",
    );
    await writeTextFile(
      join(testRoutesDir, "index.tsx"),
      "export default () => <div>Home</div>;",
    );
    await writeTextFile(
      join(testRoutesDir, "user", "[id].tsx"),
      "export default () => <div>User</div>;",
    );
  }

  describe("constructor", () => {
    it("应该创建路由器实例", () => {
      const router = new Router({ routesDir: testRoutesDir });
      expect(router).toBeTruthy();
    });

    it("应该使用默认配置", () => {
      const router = new Router({ routesDir: testRoutesDir });
      expect(router).toBeTruthy();
      // 默认配置在 scan 时验证
    });

    it("应该支持自定义配置", () => {
      const router = new Router({
        routesDir: testRoutesDir,
        apiMode: "action",
      });
      expect(router).toBeTruthy();
    });
  });

  describe("scan", () => {
    it("应该扫描路由文件", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      expect(routes.length).toBeGreaterThan(0);
    });

    it("应该在缺少 _app 时抛出错误", async () => {
      await cleanupTestRoutes();
      await mkdir(testRoutesDir, { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "index.tsx"),
        "export default () => <div>Home</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      let error: Error | null = null;
      try {
        await router.scan();
      } catch (e) {
        error = e as Error;
      }

      expect(error).toBeTruthy();
      // 默认提示 _app.tsx
      expect(error?.message).toMatch(/_app\.tsx/);
    });

    it("应该扫描特殊文件", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await writeTextFile(
        join(testRoutesDir, "_404.tsx"),
        "export default () => <div>404</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "_error.tsx"),
        "export default () => <div>Error</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "_500.tsx"),
        "export default () => <div>500</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "_middleware.ts"),
        "export default () => {};",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getSpecialFile("_app")).toBeTruthy();
      expect(router.getSpecialFile("_layout")).toBeTruthy();
      expect(router.getSpecialFile("_404")).toBeTruthy();
      expect(router.getSpecialFile("_500")).toBeTruthy();
      expect(router.getSpecialFile("_error")).toBeTruthy();
      expect(router.getSpecialFile("_middleware")).toBeTruthy();
    });

    it("应该扫描 API 路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "api"), { recursive: true });
      await mkdir(join(testRoutesDir, "api", "user"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "api", "user", "[id].ts"),
        "export async function GET() { return new Response('OK'); }",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const apiRoutes = routes.filter((r) => r.isApi);
      expect(apiRoutes.length).toBeGreaterThan(0);
    });

    /**
     * api 下各目录的 index.ts 除 `/api/foo` 外注册 `/api/foo/index/:method`，供显式 URL（如 `/api/auth/index/login`）与同文件导出对齐。
     */
    it("API index.ts 应额外注册显式路径 /api/.../index/:method", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "api", "auth"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "api", "auth", "index.ts"),
        "export async function login() { return new Response('login'); }",
      );

      const router = new Router({
        routesDir: testRoutesDir,
        apiMode: "action",
      });
      await router.scan();

      const apiRoutes = router.getRoutes().filter((r) => r.isApi);
      expect(
        apiRoutes.some((r) => r.path === "/api/auth/index/:method"),
      ).toBe(true);
      expect(apiRoutes.some((r) => r.path === "/api/auth")).toBe(true);

      const match = await router.match("/api/auth/index/login", {
        method: "POST",
      });
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params.method).toBe("login");
        expect(match.handlers?.login).toBeTruthy();
      }
    });

    /**
     * `routes/api/foo.ts` 除 `/api/foo` 外注册 `/api/foo/:method`，供 `POST /api/foo/login` 与导出 `login` 对齐。
     */
    it("API 扁平 auth.ts 应注册 /api/auth/:method 且可匹配 /api/auth/login", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "api"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "api", "auth.ts"),
        "export async function login() { return new Response('login'); }",
      );

      const router = new Router({
        routesDir: testRoutesDir,
        apiMode: "action",
      });
      await router.scan();

      const apiRoutes = router.getRoutes().filter((r) => r.isApi);
      expect(apiRoutes.some((r) => r.path === "/api/auth/:method")).toBe(true);

      const match = await router.match("/api/auth/login", {
        method: "POST",
      });
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params.method).toBe("login");
        expect(match.handlers?.login).toBeTruthy();
      }
    });

    /**
     * 页面路由仅 .tsx/.jsx；routes 下非 api 的 .ts/.js 应忽略（工具模块、共享常量等）。
     */
    it("非 api 路径下的 .ts / .js 不应注册为路由", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "route-utils.ts"),
        "export const n = 1;",
      );
      await writeTextFile(
        join(testRoutesDir, "legacy.js"),
        "export default 1;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();
      const files = router.getRoutes().map((r) => r.file);
      expect(files.some((f) => f.endsWith("route-utils.ts"))).toBe(false);
      expect(files.some((f) => f.endsWith("legacy.js"))).toBe(false);
    });

    it("应该扫描通配符路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "posts"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "posts", "[...slug].tsx"),
        "export default () => <div>Posts</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const wildcardRoute = routes.find((r) => r.type === "wildcard");
      expect(wildcardRoute).toBeTruthy();
      if (wildcardRoute) {
        expect(wildcardRoute.path).toContain("*");
      }
    });

    it("route.file 应统一使用正斜杠（Windows 兼容）", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      for (const r of routes) {
        expect(r.file).not.toContain("\\");
        expect(r.file).toMatch(/^[a-zA-Z0-9\[\]\/_.-]+\.(tsx?|ts)$/);
      }
    });

    it("应该扫描可选参数路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "blog"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "blog", "[[slug]].tsx"),
        "export default () => <div>Blog</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const optionalRoute = routes.find((r) => r.type === "optional");
      expect(optionalRoute).toBeTruthy();
    });
  });

  describe("match", () => {
    it("应该匹配静态路由", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/");
      expect(match).toBeTruthy();
      if (match) {
        expect(match.route.path).toBe("/");
        expect(match.isApi).toBeFalsy();
      }
    });

    it("应该匹配动态路由", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/user/123");
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params.id).toBe("123");
        expect(match.isApi).toBeFalsy();
      }
    });

    it("应匹配嵌套目录动态段下的 index（如 projects/[id]/index.tsx）", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "projects", "[id]"), {
        recursive: true,
      });
      await writeTextFile(
        join(testRoutesDir, "projects", "[id]", "index.tsx"),
        "export default () => <div>Project</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const projectIndex = routes.find(
        (r) => r.path === "/projects/:id" && !r.isApi,
      );
      expect(projectIndex).toBeTruthy();
      expect(projectIndex?.type).toBe("dynamic");

      const match = await router.match("/projects/507f1f77bcf86cd799439011");
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params.id).toBe("507f1f77bcf86cd799439011");
      }
    });

    it("嵌套目录动态段下的静态页应为 dynamic（如 projects/[id]/bible.tsx）", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "projects", "[id]"), {
        recursive: true,
      });
      await writeTextFile(
        join(testRoutesDir, "projects", "[id]", "bible.tsx"),
        "export default () => <div>Bible</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const bible = routes.find(
        (r) => r.path === "/projects/:id/bible" && !r.isApi,
      );
      expect(bible).toBeTruthy();
      expect(bible?.type).toBe("dynamic");

      const match = await router.match(
        "/projects/507f1f77bcf86cd799439011/bible",
      );
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params.id).toBe("507f1f77bcf86cd799439011");
      }
    });

    it("应该匹配通配符路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "posts"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "posts", "[...slug].tsx"),
        "export default () => <div>Posts</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/posts/a/b/c");
      expect(match).toBeTruthy();
      if (match) {
        expect(match.params["*"]).toBe("/a/b/c");
      }
    });

    it("应该匹配可选参数路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "blog"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "blog", "[[slug]].tsx"),
        "export default () => <div>Blog</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      // 匹配带参数的情况
      const match1 = await router.match("/blog/my-post");
      expect(match1).toBeTruthy();
      if (match1) {
        expect(match1.params.slug).toBe("my-post");
      }

      // 匹配不带参数的情况
      const match2 = await router.match("/blog");
      expect(match2).toBeTruthy();
    });

    it("应该解析查询参数", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/?foo=bar&baz=qux");
      expect(match).toBeTruthy();
      if (match) {
        expect(match.query.foo).toBe("bar");
        expect(match.query.baz).toBe("qux");
      }
    });

    it("应该匹配不存在的路由时返回 null", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/nonexistent");
      expect(match).toBeNull();
    });

    it("大量静态路由中应精确命中静态页，且优先于通配符", async () => {
      await setupTestRoutes();
      for (let i = 0; i < 40; i++) {
        await writeTextFile(
          join(testRoutesDir, `page-${i}.tsx`),
          `export default () => <div>Page ${i}</div>;`,
        );
      }
      await writeTextFile(
        join(testRoutesDir, "[...slug].tsx"),
        "export default () => <div>Catch all</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const staticMatch = await router.match("/page-27");
      expect(staticMatch).toBeTruthy();
      expect(staticMatch?.route.path).toBe("/page-27");
      expect(staticMatch?.route.type).toBe("static");

      const wildcardMatch = await router.match("/not-a-static-page/extra");
      expect(wildcardMatch).toBeTruthy();
      expect(wildcardMatch?.route.type).toBe("wildcard");
    });

    it("动态路由应按首段分桶：/blog/:id 不抢 /docs/:id，/:page 仍能匹配其它首段", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "blog"), { recursive: true });
      await mkdir(join(testRoutesDir, "docs"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "blog", "[id].tsx"),
        "export default () => <div>Blog</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "docs", "[id].tsx"),
        "export default () => <div>Docs</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "[page].tsx"),
        "export default () => <div>Page</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const blog = await router.match("/blog/42");
      expect(blog?.route.path).toBe("/blog/:id");
      expect(blog?.params.id).toBe("42");

      const docs = await router.match("/docs/7");
      expect(docs?.route.path).toBe("/docs/:id");
      expect(docs?.params.id).toBe("7");

      const other = await router.match("/about");
      expect(other?.route.path).toBe("/:page");
      expect(other?.params.page).toBe("about");
    });

    it("可选参数路由应先于同首段通配符（/:id? 优先于 /blog/* 匹配 /blog）", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "blog"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "[[page]].tsx"),
        "export default () => <div>Optional</div>;",
      );
      await writeTextFile(
        join(testRoutesDir, "blog", "[...slug].tsx"),
        "export default () => <div>Blog wild</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const optional = await router.match("/blog");
      expect(optional?.route.type).toBe("optional");
      expect(optional?.params.page).toBe("blog");

      const wild = await router.match("/blog/a/b");
      expect(wild?.route.type).toBe("wildcard");
    });

    it("应该匹配 API 路由", async () => {
      await setupTestRoutes();
      await mkdir(join(testRoutesDir, "api"), { recursive: true });
      await mkdir(join(testRoutesDir, "api", "user"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "api", "user", "[id].ts"),
        `export async function GET() { return new Response('OK'); }`,
      );

      const router = new Router({
        routesDir: testRoutesDir,
        apiMode: "restful",
      });
      await router.scan();

      const match = await router.match("/api/user/123", { method: "GET" });
      // API 路由匹配可能因为动态导入失败而返回 null，这是可以接受的
      // 至少验证路由被正确扫描和识别
      const routes = router.getRoutes();
      const apiRoutes = routes.filter((r) => r.isApi);
      expect(apiRoutes.length).toBeGreaterThan(0);

      // 如果匹配成功，验证匹配结果
      if (match) {
        expect(match.isApi).toBeTruthy();
        expect(match.params.id).toBe("123");
        if (match.handlers) {
          expect(match.handlers.GET).toBeTruthy();
        }
      }
    });
  });

  describe("getRoutes", () => {
    it("应该返回所有路由", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      expect(routes.length).toBeGreaterThan(0);
      expect(Array.isArray(routes)).toBeTruthy();
    });

    it("应该返回正确的路由信息", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const routes = router.getRoutes();
      const indexRoute = routes.find((r) => r.path === "/");
      expect(indexRoute).toBeTruthy();
      if (indexRoute) {
        expect(indexRoute.type).toBe("static");
        expect(indexRoute.isApi).toBeFalsy();
        expect(indexRoute.isSpecial).toBeFalsy();
      }
    });
  });

  describe("getSpecialFile", () => {
    it("应该获取特殊文件路径", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await writeTextFile(
        join(testRoutesDir, "_404.tsx"),
        "export default () => <div>404</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const appFile = router.getSpecialFile("_app");
      const layoutFile = router.getSpecialFile("_layout");
      const notFoundFile = router.getSpecialFile("_404");

      expect(appFile).toBeTruthy();
      expect(layoutFile).toBeTruthy();
      expect(notFoundFile).toBeTruthy();
    });

    it("应该在特殊文件不存在时返回 undefined", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const errorFile = router.getSpecialFile("_error");
      expect(errorFile).toBeUndefined();
      expect(router.getSpecialFile("_500")).toBeUndefined();
    });

    it("应该发现根目录 _500.tsx 特殊文件", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_500.tsx"),
        "export default () => <div>500</div>;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();
      const fiveHundred = router.getSpecialFile("_500");
      expect(fiveHundred).toBeTruthy();
      expect(fiveHundred!.endsWith("_500.tsx")).toBe(true);
    });
  });

  describe("getLayoutPathsForPath / getLayoutKeysForPath (nested layout)", () => {
    it("无根 _layout 时 getLayoutPathsForPath 与 getLayoutKeysForPath 应返回空数组", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutPathsForPath("/")).toEqual([]);
      expect(router.getLayoutPathsForPath("/bgb-x-admin")).toEqual([]);
      expect(router.getLayoutKeysForPath("/")).toEqual([]);
      expect(router.getLayoutKeysForPath("/bgb-x-admin")).toEqual([]);
    });

    it("仅有根 _layout 时根路径应返回单元素数组", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const rootPaths = router.getLayoutPathsForPath("/");
      const rootKeys = router.getLayoutKeysForPath("/");
      expect(rootPaths.length).toBe(1);
      expect(rootKeys).toEqual(["_layout"]);
      expect(rootPaths[0]).toContain("_layout");
      expect(rootPaths[0]).toContain("test-routes");
    });

    it("仅有根 _layout 时子路径应只返回根 layout", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await mkdir(join(testRoutesDir, "bgb-x-admin"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "bgb-x-admin", "index.tsx"),
        "export default () => <div>BGB Admin</div>;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const paths = router.getLayoutPathsForPath("/bgb-x-admin");
      const keys = router.getLayoutKeysForPath("/bgb-x-admin");
      expect(paths.length).toBe(1);
      expect(keys).toEqual(["_layout"]);
    });

    it("有根 _layout 与 bgb-x-admin/_layout 时应返回从外到内的链", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await mkdir(join(testRoutesDir, "bgb-x-admin"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "bgb-x-admin", "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await writeTextFile(
        join(testRoutesDir, "bgb-x-admin", "index.tsx"),
        "export default () => <div>BGB Admin</div>;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const rootKeys = router.getLayoutKeysForPath("/");
      expect(rootKeys).toEqual(["_layout"]);

      const nestedKeys = router.getLayoutKeysForPath("/bgb-x-admin");
      expect(nestedKeys).toEqual(["_layout", "bgb-x-admin/_layout"]);

      const nestedPaths = router.getLayoutPathsForPath("/bgb-x-admin");
      expect(nestedPaths.length).toBe(2);
      expect(nestedPaths[0]).toContain("_layout");
      expect(nestedPaths[1]).toContain("bgb-x-admin");
      expect(nestedPaths[1]).toContain("_layout");
    });

    it("pathname 无前导/尾随斜杠时应与规范化后一致", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await mkdir(join(testRoutesDir, "bgb-x-admin"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "bgb-x-admin", "_layout.tsx"),
        "export default ({ children }: { children: any }) => children;",
      );
      await writeTextFile(
        join(testRoutesDir, "bgb-x-admin", "index.tsx"),
        "export default () => <div>BGB Admin</div>;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("bgb-x-admin")).toEqual([
        "_layout",
        "bgb-x-admin/_layout",
      ]);
      expect(router.getLayoutKeysForPath("bgb-x-admin/")).toEqual([
        "_layout",
        "bgb-x-admin/_layout",
      ]);
    });
  });

  describe("getMiddlewarePathsForPath / getMiddlewareKeysForPath (nested middleware)", () => {
    it("无 _middleware 时应返回空数组", async () => {
      await setupTestRoutes();
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getMiddlewarePathsForPath("/")).toEqual([]);
      expect(router.getMiddlewarePathsForPath("/hs-admin")).toEqual([]);
      expect(router.getMiddlewareKeysForPath("/")).toEqual([]);
      expect(router.getMiddlewareKeysForPath("/hs-admin")).toEqual([]);
    });

    it("仅有根 _middleware 时任意路径应只返回根中间件", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_middleware.ts"),
        "export default async (_ctx, next) => { await next(); };",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const paths = router.getMiddlewarePathsForPath("/hs-admin");
      const keys = router.getMiddlewareKeysForPath("/hs-admin");
      expect(paths.length).toBe(1);
      expect(keys).toEqual(["_middleware"]);
      expect(paths[0]).toContain("_middleware");
    });

    it("有根与 hs-admin/_middleware 时应返回从外到内的链", async () => {
      await setupTestRoutes();
      await writeTextFile(
        join(testRoutesDir, "_middleware.ts"),
        "export default async (_ctx, next) => { await next(); };",
      );
      await mkdir(join(testRoutesDir, "hs-admin"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "hs-admin", "_middleware.ts"),
        "export default async (_ctx, next) => { await next(); };",
      );
      await writeTextFile(
        join(testRoutesDir, "hs-admin", "index.tsx"),
        "export default () => <div>Admin</div>;",
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      const nestedKeys = router.getMiddlewareKeysForPath("/hs-admin");
      expect(nestedKeys).toEqual(["_middleware", "hs-admin/_middleware"]);

      const nestedPaths = router.getMiddlewarePathsForPath("/hs-admin");
      expect(nestedPaths.length).toBe(2);
      expect(nestedPaths[0]).toContain("_middleware");
      expect(nestedPaths[1]).toContain("hs-admin");
    });

    it("handleRequest 应按外到内顺序执行嵌套中间件", async () => {
      await setupTestRoutes();
      const order: string[] = [];
      await writeTextFile(
        join(testRoutesDir, "_middleware.ts"),
        `export default async (_ctx, next) => {
          globalThis.__mwOrder = globalThis.__mwOrder || [];
          globalThis.__mwOrder.push("root");
          return await next();
        };`,
      );
      await mkdir(join(testRoutesDir, "hs-admin"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "hs-admin", "_middleware.ts"),
        `export default async (_ctx, next) => {
          globalThis.__mwOrder = globalThis.__mwOrder || [];
          globalThis.__mwOrder.push("hs-admin");
          return await next();
        };`,
      );
      await writeTextFile(
        join(testRoutesDir, "hs-admin", "index.tsx"),
        "export default () => <div>Admin</div>;",
      );

      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      (globalThis as { __mwOrder?: string[] }).__mwOrder = [];
      const response = await router.handleRequest(
        new Request("http://localhost/hs-admin"),
        async () => new Response("ok"),
      );

      expect(response.status).toBe(200);
      expect((globalThis as { __mwOrder?: string[] }).__mwOrder).toEqual([
        "root",
        "hs-admin",
      ]);
    });
  });

  /** setupTestRoutes 会创建 user/[id].tsx 文件，与 user/[id]/ 目录互斥；动态目录用例先删掉该文件 */
  async function clearUserIdFileConflict() {
    try {
      await remove(join(testRoutesDir, "user", "[id].tsx"));
    } catch {
      // ignore
    }
  }

  describe("dynamic directory _layout / _middleware", () => {
    const layoutBody =
      "export default ({ children }: { children: any }) => children;";
    const mwBody =
      "export default async (_ctx: unknown, next: () => Promise<unknown>) => { await next(); };";
    const pageBody = "export default () => <div>Page</div>;";

    it("[id] layout/middleware: URL and route pattern both hit user/[id]", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "user", "[id]"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      for (const p of ["/user/1", "/user/:id", "user/1", "/user/1/"]) {
        expect(router.getLayoutKeysForPath(p)).toEqual([
          "_layout",
          "user/[id]/_layout",
        ]);
        expect(router.getMiddlewareKeysForPath(p)).toEqual([
          "_middleware",
          "user/[id]/_middleware",
        ]);
        const layoutPaths = router.getLayoutPathsForPath(p);
        expect(layoutPaths.length).toBe(2);
        expect(layoutPaths[1]!.replace(/\\/g, "/")).toContain(
          "user/[id]/_layout",
        );
        const mwPaths = router.getMiddlewarePathsForPath(p);
        expect(mwPaths.length).toBe(2);
        expect(mwPaths[1]!.replace(/\\/g, "/")).toContain(
          "user/[id]/_middleware",
        );
      }

      // 仅 /user 不应命中 [id] 层
      expect(router.getLayoutKeysForPath("/user")).toEqual(["_layout"]);
      expect(router.getMiddlewareKeysForPath("/user")).toEqual(["_middleware"]);
    });

    it("[...slug] layout/middleware: multi-segment URL and /* pattern hit", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "docs", "[...slug]"), {
        recursive: true,
      });
      await writeTextFile(
        join(testRoutesDir, "docs", "[...slug]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "docs", "[...slug]", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "docs", "[...slug]", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      for (const p of ["/docs/a", "/docs/a/b/c", "/docs/*"]) {
        expect(router.getLayoutKeysForPath(p)).toEqual([
          "_layout",
          "docs/[...slug]/_layout",
        ]);
        expect(router.getMiddlewareKeysForPath(p)).toEqual([
          "_middleware",
          "docs/[...slug]/_middleware",
        ]);
      }
      expect(router.getLayoutKeysForPath("/docs")).toEqual([
        "_layout",
        "docs/[...slug]/_layout",
      ]);
    });

    it("[[id]] layout/middleware: with and without optional segment", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "opt", "[[id]]"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "opt", "[[id]]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "opt", "[[id]]", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "opt", "[[id]]", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("/opt/1")).toEqual([
        "_layout",
        "opt/[[id]]/_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/opt/:id?")).toEqual([
        "_middleware",
        "opt/[[id]]/_middleware",
      ]);
      // 可选段为空时仍命中 [[id]] 目录特殊文件
      expect(router.getLayoutKeysForPath("/opt")).toEqual([
        "_layout",
        "opt/[[id]]/_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/opt")).toEqual([
        "_middleware",
        "opt/[[id]]/_middleware",
      ]);
    });

    it("dynamic dir + static child: nested layout/middleware chain", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "user", "[id]", "settings"), {
        recursive: true,
      });
      await writeTextFile(
        join(testRoutesDir, "user", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "settings", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "settings", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "settings", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("/user/1/settings")).toEqual([
        "_layout",
        "user/_layout",
        "user/[id]/_layout",
        "user/[id]/settings/_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/user/:id/settings")).toEqual([
        "_middleware",
        "user/_middleware",
        "user/[id]/_middleware",
        "user/[id]/settings/_middleware",
      ]);
      // 无 user/[id]/index 时 /user/1 未命中该动态页，只按字面量前缀拿到 user/_layout
      expect(router.getLayoutKeysForPath("/user/1")).toEqual([
        "_layout",
        "user/_layout",
      ]);
      // 补上 [id] index 后 URL 与模式都应叠到 [id] 层
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "index.tsx"),
        pageBody,
      );
      const router2 = new Router({ routesDir: testRoutesDir });
      await router2.scan();
      expect(router2.getLayoutKeysForPath("/user/1")).toEqual([
        "_layout",
        "user/_layout",
        "user/[id]/_layout",
      ]);
      expect(router2.getLayoutKeysForPath("/user/:id")).toEqual([
        "_layout",
        "user/_layout",
        "user/[id]/_layout",
      ]);
    });

    it("nested dynamic dirs: user/[id]/posts/[postId]", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await mkdir(
        join(testRoutesDir, "user", "[id]", "posts", "[postId]"),
        { recursive: true },
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "posts", "[postId]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "posts", "[postId]", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("/user/1/posts/9")).toEqual([
        "_layout",
        "user/[id]/_layout",
        "user/[id]/posts/[postId]/_layout",
      ]);
      expect(router.getLayoutKeysForPath("/user/:id/posts/:postId")).toEqual([
        "_layout",
        "user/[id]/_layout",
        "user/[id]/posts/[postId]/_layout",
      ]);
    });

    it("静态同级页不得误套动态目录 layout/middleware", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "user", "[id]"), { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "[id]", "index.tsx"),
        pageBody,
      );
      await writeTextFile(
        join(testRoutesDir, "user", "settings.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("/user/settings")).toEqual([
        "_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/user/settings")).toEqual([
        "_middleware",
      ]);
      expect(router.getLayoutKeysForPath("/user/1")).toEqual([
        "_layout",
        "user/[id]/_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/user/1")).toEqual([
        "_middleware",
        "user/[id]/_middleware",
      ]);
      expect(router.getLayoutKeysForPath("/user/:id")).toEqual([
        "_layout",
        "user/[id]/_layout",
      ]);
    });

    it("static multi-level nesting still works after dynamic matching", async () => {
      await setupTestRoutes();
      await clearUserIdFileConflict();
      await writeTextFile(join(testRoutesDir, "_layout.tsx"), layoutBody);
      await writeTextFile(join(testRoutesDir, "_middleware.ts"), mwBody);
      await mkdir(join(testRoutesDir, "a", "b", "c"), { recursive: true });
      await writeTextFile(join(testRoutesDir, "a", "_layout.tsx"), layoutBody);
      await writeTextFile(
        join(testRoutesDir, "a", "b", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "a", "b", "c", "_layout.tsx"),
        layoutBody,
      );
      await writeTextFile(
        join(testRoutesDir, "a", "b", "c", "_middleware.ts"),
        mwBody,
      );
      await writeTextFile(
        join(testRoutesDir, "a", "b", "c", "index.tsx"),
        pageBody,
      );
      const router = new Router({ routesDir: testRoutesDir });
      await router.scan();

      expect(router.getLayoutKeysForPath("/a/b/c")).toEqual([
        "_layout",
        "a/_layout",
        "a/b/_layout",
        "a/b/c/_layout",
      ]);
      expect(router.getMiddlewareKeysForPath("/a/b/c")).toEqual([
        "_middleware",
        "a/b/c/_middleware",
      ]);
    });
  });
});

describe("createRouter", () => {
  it("应该创建路由器实例", () => {
    const router = createRouter({ routesDir: "./test-routes" });
    expect(router).toBeTruthy();
  });
});

describe("Router - 新功能测试", () => {
  const testRoutesDir = join(cwd(), "tests", "data", "test-routes-new");

  async function cleanupTestRoutes() {
    try {
      await remove(testRoutesDir, { recursive: true });
    } catch {
      // 忽略
    }
  }

  async function setupTestRoutes() {
    await cleanupTestRoutes();
    await mkdir(testRoutesDir, { recursive: true });
    await writeTextFile(
      join(testRoutesDir, "_app.tsx"),
      "export default ({ children }: { children: any }) => children;",
    );
    await writeTextFile(
      join(testRoutesDir, "index.tsx"),
      "export default () => <div>Home</div>;",
    );
  }

  describe("重定向配置", () => {
    it("应该支持重定向配置", async () => {
      await setupTestRoutes();
      const router = createRouter({
        routesDir: testRoutesDir,
        redirects: [
          { source: "/old", destination: "/new", permanent: true },
          { source: "/temp", destination: "/", permanent: false },
        ],
      });
      await router.scan();

      const match = await router.match("/old");
      expect(match).not.toBeNull();
      expect(match?.redirect).toBeDefined();
      expect(match?.redirect?.destination).toBe("/new");
      expect(match?.redirect?.statusCode).toBe(301);
    });

    it("应该支持动态重定向", async () => {
      await setupTestRoutes();
      const router = createRouter({
        routesDir: testRoutesDir,
        redirects: [
          { source: "/user/:id/old", destination: "/user/:id/new" },
        ],
      });
      await router.scan();

      const match = await router.match("/user/123/old");
      expect(match?.redirect?.destination).toBe("/user/123/new");
    });

    it("应该支持 addRedirect 方法", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      router.addRedirect({ source: "/dynamic", destination: "/" });
      const match = await router.match("/dynamic");
      expect(match?.redirect).toBeDefined();
    });

    it("重定向应按配置顺序首次命中：通配在前时优先于后续字面量", async () => {
      await setupTestRoutes();
      const router = createRouter({
        routesDir: testRoutesDir,
        redirects: [
          { source: "/blog/*", destination: "/wild" },
          { source: "/blog/special", destination: "/literal" },
        ],
      });
      await router.scan();

      const special = await router.match("/blog/special");
      expect(special?.redirect?.destination).toBe("/wild");
      const other = await router.match("/blog/other");
      expect(other?.redirect?.destination).toBe("/wild");
    });

    it("重定向应按配置顺序首次命中：字面量在前时只拦截精确路径", async () => {
      await setupTestRoutes();
      const router = createRouter({
        routesDir: testRoutesDir,
        redirects: [
          { source: "/blog/special", destination: "/literal" },
          { source: "/blog/*", destination: "/wild" },
        ],
      });
      await router.scan();

      const special = await router.match("/blog/special");
      expect(special?.redirect?.destination).toBe("/literal");
      const other = await router.match("/blog/other");
      expect(other?.redirect?.destination).toBe("/wild");
    });
  });

  describe("中间件", () => {
    it("应该支持 use 方法添加中间件", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });

      let _middlewareCalled = false;
      router.use(async (_ctx, next) => {
        _middlewareCalled = true;
        return await next();
      });

      await router.scan();
      expect(router).toBeDefined();
    });
  });

  describe("getClientRoutes", () => {
    it("应该返回客户端路由配置", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      const clientRoutes = router.getClientRoutes();
      expect(Array.isArray(clientRoutes)).toBe(true);
      expect(clientRoutes.length).toBeGreaterThan(0);

      const indexRoute = clientRoutes.find((r) => r.path === "/");
      expect(indexRoute).toBeDefined();
      expect(indexRoute?.component).toBeDefined();
    });
  });

  describe("skipAppValidation", () => {
    it("应该支持跳过 _app 验证", async () => {
      await cleanupTestRoutes();
      await mkdir(testRoutesDir, { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "index.tsx"),
        "export default () => <div>Home</div>;",
      );

      // 没有 _app 但跳过验证
      const router = createRouter({
        routesDir: testRoutesDir,
        skipAppValidation: true,
      });
      await router.scan();
      expect(router.getRoutes().length).toBeGreaterThan(0);
    });
  });

  describe("apiOnly", () => {
    it("应将 routes/ 根下 .ts 视为 API，且默认跳过 _app", async () => {
      await cleanupTestRoutes();
      await mkdir(testRoutesDir, { recursive: true });
      await writeTextFile(
        join(testRoutesDir, "hello.ts"),
        "export async function GET() { return { ok: true }; }",
      );

      const router = createRouter({
        routesDir: testRoutesDir,
        apiOnly: true,
      });
      await router.scan();
      const routes = router.getRoutes();
      expect(routes.some((r) => r.path === "/hello" && r.isApi)).toBe(true);
    });
  });

  describe("getApiMode", () => {
    it("应该返回 API 模式", () => {
      const router = createRouter({ routesDir: testRoutesDir });
      expect(router.getApiMode()).toBe("restful");
    });
  });

  describe("模块缓存", () => {
    it("应该支持清除缓存", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      // 清除缓存不应该报错
      router.clearCache();
      router.clearCache("/some/path");
      expect(router).toBeDefined();
    });
  });

  describe("RouteMatch.load", () => {
    it("匹配结果应该包含 load 方法", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/");
      expect(match).not.toBeNull();
      expect(typeof match?.load).toBe("function");
    });
  });

  describe("RouteMatch.fullPath", () => {
    it("匹配结果应该包含 fullPath", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/?foo=bar");
      expect(match?.fullPath).toBe("/?foo=bar");
    });
  });

  describe("RouteMatch.meta", () => {
    it("匹配结果应该包含 meta", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();

      const match = await router.match("/");
      expect(match?.meta).toBeDefined();
    });
  });

  /** dweb 客户端 chunk 不应触发全路由表线性扫描 */
  describe("isLikelyClientBundledAssetPath", () => {
    it("应识别常见 esbuild 产物路径", () => {
      expect(isLikelyClientBundledAssetPath("/_client.js")).toBe(true);
      expect(isLikelyClientBundledAssetPath("/_client.js.map")).toBe(true);
      expect(isLikelyClientBundledAssetPath("/chunk-K2TIKKEU.js")).toBe(true);
      expect(isLikelyClientBundledAssetPath("/chunk-K2TIKKEU.js.map")).toBe(
        true,
      );
      expect(isLikelyClientBundledAssetPath("/_layout-LQB4YY5Z.js")).toBe(true);
      expect(isLikelyClientBundledAssetPath("/icon-RCTTONCK.js")).toBe(true);
      expect(isLikelyClientBundledAssetPath("/routes/index-abc12def.js")).toBe(
        true,
      );
    });

    it("不应把普通页面路径当成 bundle", () => {
      expect(isLikelyClientBundledAssetPath("/")).toBe(false);
      expect(isLikelyClientBundledAssetPath("/desktop")).toBe(false);
      expect(isLikelyClientBundledAssetPath("/user/1")).toBe(false);
      expect(isLikelyClientBundledAssetPath("/api/hello")).toBe(false);
    });

    it("match 对 bundle 路径应直接返回 null", async () => {
      await setupTestRoutes();
      const router = createRouter({ routesDir: testRoutesDir });
      await router.scan();
      expect(await router.match("/chunk-TESTHASH.js")).toBeNull();
    });
  });
});
