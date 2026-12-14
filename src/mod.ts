/**
 * @module @dreamer/router
 *
 * 文件路由系统，提供统一的文件路由接口，支持服务端路由匹配（SSR）和 API 路由。
 *
 * 功能特性：
 * - 文件路由系统：基于文件系统自动生成路由，文件结构即路由结构
 * - 路由类型支持：静态路由、动态路由、通配符路由、可选参数路由
 * - API 路由支持：RESTful 形式（HTTP 方法）和操作方法形式（函数名）
 * - 特殊文件处理：_app（.tsx）、_layout、_404、_500、_error、_middleware.ts
 * - 服务端路由匹配：路由参数解析、查询参数解析、SSR 支持
 * - 路由重定向：支持路由级别的重定向配置
 * - 中间件链：支持多个中间件链式执行
 * - 路由元数据：支持为路由添加自定义元数据
 *
 * 环境兼容性：
 * - 服务端：✅ 支持（Deno 和 Bun 运行时）
 *
 * @example
 * ```typescript
 * import { createRouter } from "jsr:@dreamer/router";
 *
 * const router = createRouter({
 *   routesDir: "./src/routes",
 *   apiMode: "restful",
 *   redirects: [
 *     { source: "/old-page", destination: "/new-page", permanent: true },
 *   ],
 * });
 *
 * await router.scan();
 * const match = await router.match("/user/123");
 * ```
 */

// 导入 runtime-adapter 提供的文件系统 API（兼容 Deno 和 Bun）
import { cwd, join, readdir, stat } from "@dreamer/runtime-adapter";
// 服务端 i18n（错误与日志文案）
import { $tr, type Locale } from "./i18n.ts";
import {
  buildRouteMatchPrep,
  compareRoutesForScanOrder,
  firstLiteralRouteSegment,
  firstPathSegment,
  matchRoutePattern,
  mergeByAscendingIndex,
  type RouteMatchPrep,
} from "./core.ts";

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 路由元数据类型
 */
export interface RouteMeta {
  /** 页面标题 */
  title?: string;
  /** 是否需要认证 */
  requiresAuth?: boolean;
  /** 缓存策略 */
  cache?: "no-store" | "force-cache" | number;
  /** 自定义数据 */
  [key: string]: unknown;
}

/**
 * 重定向配置
 */
export interface RedirectConfig {
  /** 源路径（支持动态参数，如 /old/:id） */
  source: string;
  /** 目标路径（支持参数引用，如 /new/:id） */
  destination: string;
  /** 是否为永久重定向（301），默认 false（302） */
  permanent?: boolean;
  /** 状态码（覆盖 permanent 设置） */
  statusCode?: 301 | 302 | 303 | 307 | 308;
}

/** 注册时预计算的重定向条目，匹配仍按列表顺序首次命中 */
interface PreparedRedirect {
  kind: "static" | "wildcard" | "dynamic";
  source: string;
  destination: string;
  statusCode: number;
  wildcardPrefix?: string;
  sourceParts?: string[];
  paramNames?: Array<string | null>;
}

/**
 * 中间件上下文
 */
export interface MiddlewareContext {
  /** 请求对象 */
  request: Request;
  /** 路由参数 */
  params: Record<string, string>;
  /** 查询参数 */
  query: Record<string, string>;
  /** 匹配的路由 */
  route: Route | null;
  /** 自定义数据（可在中间件间传递） */
  data: Record<string, unknown>;
}

/**
 * 中间件函数类型
 */
export type MiddlewareFunction = (
  context: MiddlewareContext,
  next: () => Promise<Response>,
) => Promise<Response> | Response;

/**
 * 路由配置选项
 *
 * 说明：engine、ssr 由上层框架（如 dweb 的 render 配置）提供，服务端路由仅负责扫描、匹配、加载模块。
 */
export interface RouterOptions {
  /** 路由文件目录 */
  routesDir: string;
  /** API 路由形式（restful 或 action，默认：restful） */
  apiMode?: "restful" | "action";
  /** 重定向配置列表 */
  redirects?: RedirectConfig[];
  /** 全局中间件列表 */
  middlewares?: MiddlewareFunction[];
  /** 是否跳过 _app 验证（默认：false） */
  skipAppValidation?: boolean;
  /**
   * 纯 API 应用模式：将 routesDir 下所有非特殊路由文件视为 API handler
   * （不必放在 `api/` 子目录；通常配合 skipAppValidation）。
   * 默认 false。
   */
  apiOnly?: boolean;
  /** 是否启用详细调试日志（默认：false） */
  debug?: boolean;
  /** 服务端文案语言（如 "en-US"、"zh-CN"）；不传则从环境 LANGUAGE/LC_ALL/LANG 检测 */
  lang?: Locale;
}

/**
 * 路由类型
 */
export type RouteType = "static" | "dynamic" | "wildcard" | "optional";

/**
 * 路由信息
 */
export interface Route {
  /** 路由路径（如 /user/:id） */
  path: string;
  /** 文件路径（相对于 routesDir） */
  file: string;
  /** 完整文件路径 */
  fullPath: string;
  /** 路由类型 */
  type: RouteType;
  /** 是否为 API 路由 */
  isApi: boolean;
  /** 是否为特殊文件 */
  isSpecial: boolean;
  /** 特殊文件类型（如果有） */
  specialType?: "_app" | "_layout" | "_404" | "_500" | "_error" | "_middleware";
  /** 路由元数据 */
  meta?: RouteMeta;
  /**
   * 路径匹配预计算（与同 Route 的 path/type 对应）。
   * 同一磁盘文件可对应多条 Route（例如 api 下各目录的 index.ts 同时注册 `/api/foo` 与 `/api/foo/index/:method`），不可按 fullPath 共用一份 prep。
   */
  matchPrep?: RouteMatchPrep | null;
}

/**
 * 路由匹配结果
 */
export interface RouteMatch {
  /** 匹配的路由 */
  route: Route;
  /** 路由参数（动态路由参数） */
  params: Record<string, string>;
  /** 查询参数 */
  query: Record<string, string>;
  /** 完整路径 */
  fullPath: string;
  /** 是否为 API 路由 */
  isApi: boolean;
  /** 路由元数据 */
  meta: RouteMeta;
  /** API 处理函数（如果是 API 路由） */
  handlers?: Record<
    string,
    (request: Request, context?: any) => Promise<Response> | Response
  >;
  /** 加载页面组件 */
  load?: () => Promise<any>;
  /** 重定向信息（如果需要重定向） */
  redirect?: {
    destination: string;
    statusCode: number;
  };
}

// ============================================================================
// 客户端 bundle 路径快速排除（避免每个 JS chunk 请求都 O(routes) 扫描）
// ============================================================================

/**
 * 判断 pathname 是否像 dweb/esbuild 等产出的**客户端脚本资源**，而非应用「页面」路由。
 *
 * HTTP 中间件链里路由适配器往往先于 `/_client.js`、chunk 中间件执行；若在此处对每条请求做
 * 全表线性匹配，会产生无意义 CPU 与调试日志（如 `no match … routes count: 100`）。
 * 对明显为 bundle 的 URL 直接返回 null，跳过后续扫描。
 *
 * @param pathname 仅 pathname（含前导 `/`、无 query），与 `Router.match` 内 `cleanPath` 一致
 */
export function isLikelyClientBundledAssetPath(pathname: string): boolean {
  if (pathname === "/_client.js" || pathname === "/_client.js.map") {
    return true;
  }
  if (pathname.startsWith("/_client/") && /\.js(\.map)?$/i.test(pathname)) {
    return true;
  }
  if (/^\/chunk-[^/]+\.js(\.map)?$/i.test(pathname)) return true;
  if (/^\/_layout-[^/]+\.js(\.map)?$/i.test(pathname)) return true;
  if (/^\/icon-[^/]+\.js(\.map)?$/i.test(pathname)) return true;
  if (/^\/routes\/[\w[\]./-]+-[a-z0-9]{4,}\.js(\.map)?$/i.test(pathname)) {
    return true;
  }
  if (/^\/[\w[\]-]+-[a-z0-9]{4,}\.js(\.map)?$/i.test(pathname)) return true;
  return false;
}

// ============================================================================
// 路由器类
// ============================================================================

/**
 * 服务端模块缓存大小限制
 * 用于防止内存泄漏
 */
const MAX_MODULE_CACHE = 200;

/**
 * 文件路由路由器类
 * 提供文件路由扫描、匹配等功能
 */
export class Router {
  private routes: Route[] = [];
  /** 静态页面路由：pathname → Route，请求路径 O(1) 命中 */
  private staticPageRoutes = new Map<string, Route>();
  /** 静态 API 路由：pathname → Route */
  private staticApiRoutes = new Map<string, Route>();
  /** 页面动态路由按首段字面量分桶；保持桶内特异性顺序 */
  private dynamicPageRoutesBySegment = new Map<string, Route[]>();
  /** 首段为参数或通配的页面路由（与字面量桶按原顺序归并） */
  private dynamicPageCatchAll: Route[] = [];
  /** API 动态路由按首段字面量分桶 */
  private dynamicApiRoutesBySegment = new Map<string, Route[]>();
  private dynamicApiCatchAll: Route[] = [];
  /** 动态路由在扫描排序中的下标，用于归并时保持原特异性顺序 */
  private dynamicRouteOrder = new Map<Route, number>();
  /** 预计算后的重定向规则（保持配置顺序，首次命中有效） */
  private redirectEntries: PreparedRedirect[] = [];
  private options:
    & Required<
      Omit<
        RouterOptions,
        | "redirects"
        | "middlewares"
        | "skipAppValidation"
        | "apiOnly"
        | "debug"
        | "lang"
      >
    >
    & {
      redirects: RedirectConfig[];
      middlewares: MiddlewareFunction[];
      skipAppValidation: boolean;
      apiOnly: boolean;
      debug: boolean;
      lang?: Locale;
    };
  private specialFiles: Map<string, string> = new Map();
  /** 页面路由 route.path（规范化）-> Route，scan 时建立，查找 O(1) */
  private pageRouteByPath = new Map<string, Route>();
  /** 页面路由文件 -> 预计算的 _layout 链（外到内） */
  private layoutChainByFile = new Map<
    string,
    { keys: string[]; paths: string[] }
  >();
  /** 页面路由文件 -> 预计算的 _middleware 链（外到内） */
  private middlewareChainByFile = new Map<
    string,
    { keys: string[]; paths: string[] }
  >();
  /** 模块缓存；Map 插入序即 LRU 顺序（命中时 delete + set 移到最末） */
  private moduleCache: Map<string, any> = new Map();
  /**
   * API 文件已解析的 handlers 缓存（与 loadModule 分离；clearCache/scan 时失效）
   */
  private apiHandlersCache = new Map<
    string,
    | Record<
      string,
      (request: Request, context?: any) => Promise<Response> | Response
    >
    | null
  >();

  /**
   * 创建路由器实例
   * @param options 路由配置选项
   */
  constructor(options: RouterOptions) {
    const apiOnly = options.apiOnly === true;
    this.options = {
      apiMode: options.apiMode || "restful",
      routesDir: options.routesDir,
      redirects: options.redirects || [],
      middlewares: options.middlewares || [],
      // apiOnly 应用无页面壳，默认跳过 _app 校验（仍可显式传 false 覆盖）
      skipAppValidation: options.skipAppValidation ?? apiOnly,
      apiOnly,
      debug: options.debug ?? false,
      lang: options.lang,
    };
    this.rebuildRedirectIndex();
  }

  /**
   * 调试日志：仅当 debug 为 true 时输出
   */
  private debugLog(prefix: string, ...args: unknown[]): void {
    if (this.options.debug) {
      console.log(`[@dreamer/router:${prefix}]`, ...args);
    }
  }

  /**
   * 返回缺失时应提示的应用入口文件名（_app.tsx）
   */
  private getExpectedAppFile(): "_app.tsx" {
    return "_app.tsx";
  }

  // ==========================================================================
  // 公共方法
  // ==========================================================================

  /**
   * 扫描路由文件
   * 使用文件系统 API 扫描 routesDir 目录，生成路由配置
   */
  async scan(): Promise<void> {
    this.routes = [];
    this.specialFiles.clear();
    this.staticPageRoutes.clear();
    this.staticApiRoutes.clear();
    this.dynamicPageRoutesBySegment.clear();
    this.dynamicPageCatchAll = [];
    this.dynamicApiRoutesBySegment.clear();
    this.dynamicApiCatchAll = [];
    this.dynamicRouteOrder.clear();
    // 清除缓存（Map 插入序即 LRU）
    this.moduleCache.clear();
    this.apiHandlersCache.clear();

    try {
      await this.scanDirectory(this.options.routesDir, "");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        $tr("error.scanRoutesFailed", { message }, this.options.lang),
      );
    }

    // 按特异性排序：静态/字面量优先于动态与通配，页面与 API 分块（页面在前），不依赖 readdir 顺序
    this.routes.sort((a, b) =>
      compareRoutesForScanOrder(
        { path: a.path, type: a.type, isApi: a.isApi },
        { path: b.path, type: b.type, isApi: b.isApi },
      )
    );
    this.rebuildRouteIndex();
    this.rebuildNestedSpecialCache();

    // 验证 _app 是否存在（可配置跳过）
    if (!this.options.skipAppValidation && !this.specialFiles.has("_app")) {
      const expected = this.getExpectedAppFile();
      throw new Error(
        $tr("error.missingSpecialFile", {
          expected,
          routesDir: this.options.routesDir,
        }, this.options.lang),
      );
    }
  }

  /**
   * 匹配路由
   * @param pathname 路径（如 /user/123）
   * @param options 匹配选项
   * @returns 路由匹配结果或 null
   */
  async match(
    pathname: string,
    options?: { method?: string; request?: Request },
  ): Promise<RouteMatch | null> {
    // 解析查询参数（先于 debug，便于对 cleanPath 做 bundle 快速排除且不刷屏）
    const url = new URL(pathname, "http://localhost");
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams.entries()) {
      query[key] = value;
    }

    const cleanPath = url.pathname;

    if (isLikelyClientBundledAssetPath(cleanPath)) {
      return null;
    }

    this.debugLog("match", "pathname:", pathname, "method:", options?.method);

    // 首先检查重定向
    const redirectResult = this.checkRedirects(cleanPath);
    if (redirectResult) {
      return {
        route: {
          path: cleanPath,
          file: "",
          fullPath: "",
          type: "static",
          isApi: false,
          isSpecial: false,
        },
        params: {},
        query,
        fullPath: pathname,
        isApi: false,
        meta: {},
        redirect: redirectResult,
      };
    }

    // 尝试匹配 API 路由
    if (options?.method || cleanPath.startsWith("/api/")) {
      const apiMatch = await this.matchApiRoute(cleanPath, options?.method);
      if (apiMatch) {
        return {
          ...apiMatch,
          query,
          fullPath: pathname,
          meta: apiMatch.route.meta || {},
        };
      }
    }

    // 先 O(1) 命中静态页面，再按特异性扫描动态 / 通配路由
    const staticPage = this.staticPageRoutes.get(cleanPath);
    if (staticPage) {
      this.debugLog("match", "matched", {
        path: staticPage.path,
        file: staticPage.file,
        fullPath: staticPage.fullPath,
        params: {},
      });
      return {
        route: staticPage,
        params: {},
        query,
        fullPath: pathname,
        isApi: false,
        meta: staticPage.meta || {},
        load: () => this.loadModule(staticPage.fullPath),
      };
    }

    for (const route of this.dynamicRoutesForPath(cleanPath, false)) {
      const match = this.matchRoute(route, cleanPath);
      if (match) {
        this.debugLog("match", "matched", {
          path: route.path,
          file: route.file,
          fullPath: route.fullPath,
          params: match.params,
        });
        return {
          route,
          params: match.params,
          query,
          fullPath: pathname,
          isApi: false,
          meta: route.meta || {},
          load: () => this.loadModule(route.fullPath),
        };
      }
    }

    this.debugLog(
      "match",
      "no match for pathname:",
      pathname,
      "routes count:",
      this.routes.length,
    );
    return null;
  }

  /**
   * 处理请求（包含中间件链执行）
   * @param request 请求对象
   * @param handler 最终处理函数
   * @returns 响应对象
   */
  async handleRequest(
    request: Request,
    handler: (
      match: RouteMatch | null,
      context: MiddlewareContext,
    ) => Promise<Response>,
  ): Promise<Response> {
    const url = new URL(request.url);
    const match = await this.match(url.pathname + url.search, {
      method: request.method,
      request,
    });

    // 创建中间件上下文
    const context: MiddlewareContext = {
      request,
      params: match?.params || {},
      query: match?.query || {},
      route: match?.route || null,
      data: {},
    };

    // 加载路由级别的嵌套中间件链（根 _middleware + 子目录 _middleware，从外到内）
    const routeMiddlewares = await this.loadRouteMiddlewares(url.pathname);

    // 合并全局中间件和路由中间件
    const allMiddlewares = [...this.options.middlewares, ...routeMiddlewares];

    // 创建中间件链
    const executeMiddlewareChain = async (index: number): Promise<Response> => {
      if (index >= allMiddlewares.length) {
        // 所有中间件执行完毕，执行最终处理函数
        return await handler(match, context);
      }

      const middleware = allMiddlewares[index];
      return await middleware(context, () => executeMiddlewareChain(index + 1));
    };

    return await executeMiddlewareChain(0);
  }

  /**
   * 添加全局中间件
   * @param middleware 中间件函数
   */
  use(middleware: MiddlewareFunction): void {
    this.options.middlewares.push(middleware);
  }

  /**
   * 添加重定向配置
   * @param config 重定向配置
   */
  addRedirect(config: RedirectConfig): void {
    this.options.redirects.push(config);
    this.rebuildRedirectIndex();
  }

  /**
   * 获取所有路由
   * @returns 路由列表
   */
  getRoutes(): Route[] {
    return [...this.routes];
  }

  /**
   * 获取客户端路由配置
   * 用于服务端渲染时注入到客户端
   * @returns 客户端路由配置数组
   */
  getClientRoutes(): Array<{
    path: string;
    component: string;
    type: RouteType;
    meta?: RouteMeta;
  }> {
    return this.routes
      .filter((r) => !r.isApi && !r.isSpecial)
      .map((r) => ({
        path: r.path,
        component: r.file.replace(/\.(tsx|jsx)$/, ""),
        type: r.type,
        meta: r.meta,
      }));
  }

  /**
   * 获取特殊文件路径
   * @param type 特殊文件类型
   * @returns 文件路径或 undefined
   */
  getSpecialFile(
    type: "_app" | "_layout" | "_404" | "_500" | "_error" | "_middleware",
  ): string | undefined {
    return this.specialFiles.get(type);
  }

  /**
   * 规范化用于 layout/middleware 查找的 pathname（去 query、统一前导 /、去掉尾随 /；根为 "/"）
   */
  private normalizeLookupPathname(pathname: string): string {
    const raw = (pathname || "/").split("?")[0] || "/";
    const trimmed = raw.replace(/\/+$/g, "");
    if (!trimmed || trimmed === "") return "/";
    return trimmed.startsWith("/") ? trimmed : "/" + trimmed;
  }

  /**
   * 同步解析「该 pathname 对应的页面路由」：
   * 1) 精确匹配 route.path（dweb 常传 /user/:id）
   * 2) 静态表 / 动态模式匹配真实 URL（如 /user/1）
   * 无命中则返回 null（随后仅做字面量前缀查找，避免把 [id] 套到静态同级页）
   */
  private findPageRouteForSpecialLookup(pathname: string): Route | null {
    const cleanPath = this.normalizeLookupPathname(pathname);

    const byPattern = this.pageRouteByPath.get(cleanPath);
    if (byPattern) return byPattern;

    const staticPage = this.staticPageRoutes.get(cleanPath);
    if (staticPage) return staticPage;

    for (const route of this.dynamicRoutesForPath(cleanPath, false)) {
      if (this.matchRoute(route, cleanPath)) return route;
    }
    return null;
  }

  /**
   * 从命中路由的文件目录向上收集 specialFiles（外 → 内）。
   * route.file 形如 user/[id]/index.tsx，故能命中 user/[id]/_layout，
   * 而 user/settings.tsx 只会走到 user/ 与根，不会误套 [id]。
   */
  private collectNestedSpecialFromRouteFile(
    routeFile: string,
    special: "_layout" | "_middleware",
  ): { keys: string[]; paths: string[] } {
    const rel = this.normalizeRouteFile(routeFile || "").replace(/^\/+/, "");
    if (!rel) {
      const rootPath = this.specialFiles.get(special);
      return rootPath
        ? { keys: [special], paths: [rootPath] }
        : { keys: [], paths: [] };
    }

    const lastSlash = rel.lastIndexOf("/");
    let dir = lastSlash >= 0 ? rel.slice(0, lastSlash) : "";

    const nearestFirst: { key: string; path: string }[] = [];
    while (true) {
      const key = dir ? dir + "/" + special : special;
      const fullPath = this.specialFiles.get(key);
      if (fullPath) nearestFirst.push({ key, path: fullPath });
      if (!dir) break;
      const i = dir.lastIndexOf("/");
      dir = i >= 0 ? dir.slice(0, i) : "";
    }

    nearestFirst.reverse();
    return {
      keys: nearestFirst.map((x) => x.key),
      paths: nearestFirst.map((x) => x.path),
    };
  }

  /**
   * 无命中路由时：仅按字面量路径前缀查 specialFiles（旧行为；不会发明动态目录）
   */
  private collectNestedSpecialByLiteralPrefix(
    pathname: string,
    special: "_layout" | "_middleware",
  ): { keys: string[]; paths: string[] } {
    const normalized = this.normalizeLookupPathname(pathname);
    const segments = normalized === "/"
      ? []
      : normalized.replace(/^\//, "").split("/").filter(Boolean);
    const keys: string[] = [];
    const paths: string[] = [];
    const rootPath = this.specialFiles.get(special);
    if (rootPath) {
      keys.push(special);
      paths.push(rootPath);
    }
    for (let i = 0; i < segments.length; i++) {
      const prefix = segments.slice(0, i + 1).join("/");
      if (prefix.includes(":") || prefix.includes("*")) break;
      const key = prefix + "/" + special;
      const fullPath = this.specialFiles.get(key);
      if (fullPath) {
        keys.push(key);
        paths.push(fullPath);
      }
    }
    return { keys, paths };
  }

  /**
   * 收集 pathname 上从外到内的嵌套 _layout / _middleware。
   * 优先按命中路由的文件目录向上取；否则字面量前缀。
   */
  private collectNestedSpecialForPath(
    pathname: string,
    special: "_layout" | "_middleware",
  ): { keys: string[]; paths: string[] } {
    const route = this.findPageRouteForSpecialLookup(pathname);
    if (route?.file) {
      const file = this.normalizeRouteFile(route.file);
      const cached = special === "_layout"
        ? this.layoutChainByFile.get(file)
        : this.middlewareChainByFile.get(file);
      if (cached) {
        return { keys: cached.keys.slice(), paths: cached.paths.slice() };
      }
      return this.collectNestedSpecialFromRouteFile(route.file, special);
    }
    return this.collectNestedSpecialByLiteralPrefix(pathname, special);
  }

  /**
   * 根据路由路径获取从根到该路径的布局文件完整路径列表（用于嵌套布局）
   * 按命中路由的文件目录向上收集，支持动态目录 [id] / [...slug] / [[id]]；
   * URL（/user/1）与路由模式（/user/:id）均可；静态同级页不会误套动态目录 layout。
   * @param pathname 路由路径（如 "/"、"/bgb-x-admin"、"/user/1"），可有可无前导/尾随斜杠
   * @returns 布局文件的完整路径数组，从外到内
   */
  getLayoutPathsForPath(pathname: string): string[] {
    return this.collectNestedSpecialForPath(pathname, "_layout").paths;
  }

  /**
   * 根据路由路径获取从根到该路径的布局在 specialFiles 中的 key 列表（用于客户端按 key 动态加载）
   * 动态目录 key 保留文件系统名（如 user/[id]/_layout）
   * @param pathname 路由路径（如 "/"、"/bgb-x-admin"）
   * @returns 布局 key 数组，从外到内
   */
  getLayoutKeysForPath(pathname: string): string[] {
    return this.collectNestedSpecialForPath(pathname, "_layout").keys;
  }

  /**
   * 根据路由路径获取从根到该路径的中间件文件完整路径列表（用于嵌套中间件链）
   * 与 getLayoutPathsForPath 相同：按命中路由文件目录向上收集
   * @param pathname 路由路径（如 "/"、"/hs-admin"、"/user/1"），可有可无前导/尾随斜杠
   * @returns 中间件文件的完整路径数组，从外到内
   */
  getMiddlewarePathsForPath(pathname: string): string[] {
    return this.collectNestedSpecialForPath(pathname, "_middleware").paths;
  }

  /**
   * 根据路由路径获取从根到该路径的中间件在 specialFiles 中的 key 列表（用于客户端按 key 动态加载）
   * @param pathname 路由路径（如 "/"、"/hs-admin"）
   * @returns 中间件 key 数组，从外到内
   */
  getMiddlewareKeysForPath(pathname: string): string[] {
    return this.collectNestedSpecialForPath(pathname, "_middleware").keys;
  }
  /**
   * 加载模块（带 LRU 淘汰策略，防止内存泄漏）
   * @param filePath 文件路径
   * @returns 模块
   */
  async loadModule(filePath: string): Promise<any> {
    this.debugLog(
      "loadModule",
      "filePath:",
      filePath,
      "cached:",
      this.moduleCache.has(filePath),
    );

    // 检查缓存；delete + set 将条目移到 Map 插入序末尾（最近使用）
    if (this.moduleCache.has(filePath)) {
      const cached = this.moduleCache.get(filePath);
      this.moduleCache.delete(filePath);
      this.moduleCache.set(filePath, cached);
      return cached;
    }

    const module = await this.importModule(filePath);

    this.moduleCache.set(filePath, module);

    // LRU 淘汰：超过限制时删除最旧的（Map 插入序最早的键）
    while (this.moduleCache.size > MAX_MODULE_CACHE) {
      const oldest = this.moduleCache.keys().next().value;
      if (oldest === undefined) break;
      this.moduleCache.delete(oldest);
    }

    return module;
  }

  /**
   * 清除模块缓存
   * @param filePath 文件路径（可选，不传则清除所有）
   */
  clearCache(filePath?: string): void {
    if (filePath) {
      this.moduleCache.delete(filePath);
      this.apiHandlersCache.delete(filePath);
    } else {
      this.moduleCache.clear();
      this.apiHandlersCache.clear();
    }
  }

  /**
   * 获取 API 模式
   */
  getApiMode(): "restful" | "action" {
    return this.options.apiMode;
  }

  // ==========================================================================
  // 私有方法
  // ==========================================================================

  /**
   * 检查重定向
   */
  private rebuildRedirectIndex(): void {
    this.redirectEntries = this.options.redirects.map((redirect) => {
      const statusCode = redirect.statusCode ||
        (redirect.permanent ? 301 : 302);
      const source = redirect.source;
      if (!source.includes(":") && !source.includes("*")) {
        return {
          kind: "static" as const,
          source,
          destination: redirect.destination,
          statusCode,
        };
      }
      if (source.endsWith("*")) {
        return {
          kind: "wildcard" as const,
          source,
          destination: redirect.destination,
          statusCode,
          wildcardPrefix: source.slice(0, -1),
        };
      }
      const sourceParts = source.split("/").filter(Boolean);
      return {
        kind: "dynamic" as const,
        source,
        destination: redirect.destination,
        statusCode,
        sourceParts,
        paramNames: sourceParts.map((part) =>
          part.startsWith(":") ? part.slice(1) : null
        ),
      };
    });
  }

  private checkRedirects(
    pathname: string,
  ): { destination: string; statusCode: number } | null {
    // 按配置顺序首次命中，不把静态规则提前，以免改变与通配的先后
    for (const redirect of this.redirectEntries) {
      const match = this.matchPreparedRedirect(redirect, pathname);
      if (match) {
        let destination = redirect.destination;
        for (const [key, value] of Object.entries(match.params)) {
          destination = destination.replace(`:${key}`, value);
        }
        return { destination, statusCode: redirect.statusCode };
      }
    }
    return null;
  }

  /**
   * 用预计算条目匹配重定向源路径（语义与原 matchRedirectSource 一致）
   */
  private matchPreparedRedirect(
    redirect: PreparedRedirect,
    pathname: string,
  ): { params: Record<string, string> } | null {
    const params: Record<string, string> = {};

    if (redirect.kind === "static") {
      return redirect.source === pathname ? { params } : null;
    }

    if (redirect.kind === "wildcard") {
      const prefix = redirect.wildcardPrefix ?? "";
      if (pathname.startsWith(prefix)) {
        params["*"] = pathname.slice(prefix.length);
        return { params };
      }
      return null;
    }

    const sourceParts = redirect.sourceParts ?? [];
    const pathParts = pathname.split("/").filter(Boolean);
    if (sourceParts.length !== pathParts.length) {
      return null;
    }

    const paramNames = redirect.paramNames ?? [];
    for (let i = 0; i < sourceParts.length; i++) {
      const sourcePart = sourceParts[i]!;
      const pathPart = pathParts[i]!;
      const paramName = paramNames[i];
      if (paramName != null) {
        params[paramName] = pathPart;
      } else if (sourcePart !== pathPart) {
        return null;
      }
    }

    return { params };
  }

  /**
   * 按 pathname 加载嵌套路由中间件链（根 _middleware + 各层子目录 _middleware，从外到内）
   * @param pathname 请求路径（如 "/hs-admin/settings"）
   * @returns 中间件函数数组，按执行顺序排列
   */
  private async loadRouteMiddlewares(
    pathname: string,
  ): Promise<MiddlewareFunction[]> {
    const middlewarePaths = this.getMiddlewarePathsForPath(pathname);
    const middlewares: MiddlewareFunction[] = [];

    for (const middlewarePath of middlewarePaths) {
      try {
        const module = await this.loadModule(middlewarePath);
        if (module.default && typeof module.default === "function") {
          middlewares.push(module.default);
        }
        if (module.middleware && typeof module.middleware === "function") {
          middlewares.push(module.middleware);
        }
      } catch {
        // 中间件文件不存在或加载失败，跳过该层
      }
    }

    return middlewares;
  }

  /**
   * 递归扫描目录
   */
  private async scanDirectory(
    dirPath: string,
    relativePath: string,
  ): Promise<void> {
    try {
      const entries = await readdir(dirPath);

      for (const entry of entries) {
        const fullPath = join(dirPath, entry.name);
        const fileStat = await stat(fullPath);

        if (fileStat.isDirectory) {
          await this.scanDirectory(
            fullPath,
            relativePath ? join(relativePath, entry.name) : entry.name,
          );
        } else if (fileStat.isFile) {
          this.processFile(fullPath, relativePath, entry.name);
        }
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT" && error?.name !== "NotFound") {
        throw error;
      }
    }
  }

  /**
   * 处理路由文件
   */
  private processFile(
    fullPath: string,
    relativePath: string,
    fileName: string,
  ): void {
    // 规范化路径（Windows 兼容：join 可能产生反斜杠，统一为正斜杠）
    const normalizedPath = this.normalizeRouteFile(relativePath);

    // 检查是否为特殊文件
    if (fileName.startsWith("_")) {
      const specialType = this.getSpecialFileType(fileName);
      if (specialType) {
        // 处理嵌套的特殊文件（key 使用正斜杠，确保 Windows 下查找一致）
        const key = normalizedPath
          ? `${normalizedPath}/${specialType}`
          : specialType;
        this.specialFiles.set(key, fullPath);
        // 根目录的特殊文件也用简单 key 保存
        if (!normalizedPath) {
          this.specialFiles.set(specialType, fullPath);
        }
      }
      return;
    }

    // 判断是否为 API 路由（使用规范化后的路径，Windows 下 relativePath 可能含反斜杠）
    // apiOnly：整棵 routes/ 均为 API，不必再套 api/ 目录
    const isApi = this.options.apiOnly ||
      normalizedPath.startsWith("api/") ||
      normalizedPath.split("/").includes("api");

    const lower = fileName.toLowerCase();
    /** 页面路由仅 .tsx / .jsx，避免 routes 内工具 .ts 被当作页面 */
    const isPageRoute = !this.options.apiOnly &&
      (lower.endsWith(".tsx") || lower.endsWith(".jsx"));
    /**
     * API 目录下（或 apiOnly）仍支持 .ts / .js（及 tsx/jsx）作为 handler，与现有示例一致。
     */
    const isApiRouteFile = isApi &&
      (lower.endsWith(".ts") ||
        lower.endsWith(".js") ||
        lower.endsWith(".tsx") ||
        lower.endsWith(".jsx"));

    if (!isPageRoute && !isApiRouteFile) {
      return;
    }

    // 解析路由路径和类型（传入规范化路径，确保 route.path 正确）
    const routeInfo = this.parseRoutePath(normalizedPath, fileName, isApi);
    const nameWithoutExt = fileName.replace(/\.(tsx|ts|jsx|js)$/, "");

    // 创建路由对象（每条 Route 自带 matchPrep，避免同一文件多路由时覆盖预计算）
    const route: Route = {
      path: routeInfo.path,
      file: routeInfo.file,
      fullPath: fullPath,
      type: routeInfo.type,
      isApi: isApi,
      isSpecial: false,
      matchPrep: buildRouteMatchPrep(routeInfo.path, routeInfo.type),
    };

    this.routes.push(route);

    /**
     * API 目录下的 `index.ts` 除原有 `/api/...` 外，再注册显式路径 `/api/.../index/:method`，
     * 便于 `POST /api/auth/index/login` 与同文件导出 `login` 对齐（与 `apiMode: "action"`、RouterAdapter 的 `params.method` 配合）。
     */
    if (isApiRouteFile && nameWithoutExt === "index" && normalizedPath) {
      const explicitIndexPath = `/${normalizedPath}/index/:method`;
      const routeExplicitIndex: Route = {
        path: explicitIndexPath,
        file: routeInfo.file,
        fullPath: fullPath,
        type: "dynamic",
        isApi: true,
        isSpecial: false,
        matchPrep: buildRouteMatchPrep(explicitIndexPath, "dynamic"),
      };
      this.routes.push(routeExplicitIndex);
    }

    /**
     * API 单文件（如 `routes/api/auth.ts`）：在静态路径 `/api/auth` 上追加 **`/api/auth/:method`**，
     * 支持 `POST /api/auth/login` 与导出 `login`（`apiMode: "action"`）。
     * 与上方 `index.ts` 的 `/api/.../index/:method` 并存，旧链接仍可走带 `index` 的路径。
     */
    if (
      isApiRouteFile &&
      (routeInfo.path.startsWith("/api/") || this.options.apiOnly) &&
      !routeInfo.path.includes(":") &&
      routeInfo.type === "static"
    ) {
      const shortActionPath = `${routeInfo.path}/:method`;
      if (!this.routes.some((r) => r.path === shortActionPath)) {
        const routeShortAction: Route = {
          path: shortActionPath,
          file: routeInfo.file,
          fullPath: fullPath,
          type: "dynamic",
          isApi: true,
          isSpecial: false,
          matchPrep: buildRouteMatchPrep(shortActionPath, "dynamic"),
        };
        this.routes.push(routeShortAction);
      }
    }
  }

  /**
   * 获取特殊文件类型
   */
  private getSpecialFileType(
    fileName: string,
  ):
    | "_app"
    | "_layout"
    | "_404"
    | "_500"
    | "_error"
    | "_middleware"
    | undefined {
    if (fileName === "_app.tsx") return "_app";
    if (fileName === "_layout.tsx") return "_layout";
    if (fileName === "_404.tsx") return "_404";
    if (fileName === "_500.tsx") return "_500";
    if (fileName === "_error.tsx") return "_error";
    if (fileName === "_middleware.ts") return "_middleware";
    return undefined;
  }

  /**
   * 规范化 route.file 为统一正斜杠（Windows 兼容：确保 hydrationData.component 与客户端 ROUTE_LOADERS 一致）
   */
  private normalizeRouteFile(path: string): string {
    return path.replace(/\\/g, "/").trim();
  }

  /**
   * 解析路由路径
   */
  private parseRoutePath(
    relativePath: string,
    fileName: string,
    _isApi: boolean,
  ): { path: string; file: string; type: RouteType } {
    const nameWithoutExt = fileName.replace(/\.(tsx|ts|jsx|js)$/, "");

    // 处理 index 文件
    if (nameWithoutExt === "index") {
      let routePath = relativePath
        ? `/${relativePath.replace(/\/index$/, "")}`
        : "/";
      routePath = routePath || "/";
      /**
       * 目录名中的动态段（例：`projects/[id]/index.tsx`）必须与 `.tsx` 文件名分支一致，
       * 转为 `:param` / `*` / 可选段；否则会得到字面量 `/projects/[id]`，真实 URL 永远无法匹配。
       */
      routePath = routePath.replace(/\[\[([^\]]+)\]\]/g, ":$1?");
      routePath = routePath.replace(/\[\.\.\.([^\]]+)\]/g, "*");
      routePath = routePath.replace(/\[([^\]]+)\]/g, ":$1");

      let routeType: RouteType = "static";
      if (routePath.includes("*")) {
        routeType = "wildcard";
      } else if (/\/:[^/]+\?/.test(routePath)) {
        routeType = "optional";
      } else if (routePath.includes(":")) {
        routeType = "dynamic";
      }

      const file = this.normalizeRouteFile(
        relativePath ? `${relativePath}/${fileName}` : fileName,
      );
      return {
        path: routePath,
        file,
        type: routeType,
      };
    }

    const filePath = this.normalizeRouteFile(
      relativePath ? `${relativePath}/${fileName}` : fileName,
    );

    let routePath = relativePath ? `/${relativePath}` : "";
    routePath = `${routePath}/${nameWithoutExt}`;

    let routeType: RouteType = "static";

    // 动态路由
    if (nameWithoutExt.startsWith("[") && nameWithoutExt.endsWith("]")) {
      const paramName = nameWithoutExt.slice(1, -1);
      if (paramName.startsWith("...")) {
        routeType = "wildcard";
        routePath = routePath.replace(`/${nameWithoutExt}`, "/*");
      } else if (
        nameWithoutExt.startsWith("[[") && nameWithoutExt.endsWith("]]")
      ) {
        routeType = "optional";
        const optionalParamName = nameWithoutExt.slice(2, -2);
        routePath = routePath.replace(
          `/${nameWithoutExt}`,
          `/:${optionalParamName}?`,
        );
      } else {
        routeType = "dynamic";
        routePath = routePath.replace(`/${nameWithoutExt}`, `/:${paramName}`);
      }
    }

    // 处理路径中的动态参数
    routePath = routePath.replace(/\[\[([^\]]+)\]\]/g, ":$1?");
    routePath = routePath.replace(/\[\.\.\.([^\]]+)\]/g, "*");
    routePath = routePath.replace(/\[([^\]]+)\]/g, ":$1");

    /**
     * 动态段可出现在目录名中（如 `projects/[id]/bible.tsx`）：文件名本身是静态的，
     * 若不根据最终 path 提升类型，会残留 `type: "static"` 导致只能做字面量相等匹配。
     */
    if (routeType === "static") {
      if (routePath.includes("*")) {
        routeType = "wildcard";
      } else if (/\/:[^/]+\?/.test(routePath)) {
        routeType = "optional";
      } else if (routePath.includes(":")) {
        routeType = "dynamic";
      }
    }

    return {
      path: routePath,
      file: filePath,
      type: routeType,
    };
  }

  /**
   * scan() 排序后重建静态 Map 与动态列表，供 match / matchApiRoute 使用。
   * 同路径多条静态路由保留排序后的第一条（与原线性扫描首次命中一致）。
   */
  /**
   * scan 排序并重建路由索引后，缓存每条页面路由的 layout / middleware 链。
   * 请求路径只读这些内存表，不再全表扫描 routes。
   */
  private rebuildNestedSpecialCache(): void {
    this.pageRouteByPath.clear();
    this.layoutChainByFile.clear();
    this.middlewareChainByFile.clear();
    for (const route of this.routes) {
      if (route.isApi || route.isSpecial) continue;
      const pathKey = this.normalizeLookupPathname(route.path);
      if (!this.pageRouteByPath.has(pathKey)) {
        this.pageRouteByPath.set(pathKey, route);
      }
      if (!route.file) continue;
      const file = this.normalizeRouteFile(route.file);
      if (!this.layoutChainByFile.has(file)) {
        this.layoutChainByFile.set(
          file,
          this.collectNestedSpecialFromRouteFile(file, "_layout"),
        );
      }
      if (!this.middlewareChainByFile.has(file)) {
        this.middlewareChainByFile.set(
          file,
          this.collectNestedSpecialFromRouteFile(file, "_middleware"),
        );
      }
    }
  }

  private rebuildRouteIndex(): void {
    this.staticPageRoutes.clear();
    this.staticApiRoutes.clear();
    this.dynamicPageRoutesBySegment.clear();
    this.dynamicPageCatchAll = [];
    this.dynamicApiRoutesBySegment.clear();
    this.dynamicApiCatchAll = [];
    this.dynamicRouteOrder.clear();
    let dynamicIndex = 0;
    for (const route of this.routes) {
      if (route.type === "static") {
        const map = route.isApi ? this.staticApiRoutes : this.staticPageRoutes;
        if (!map.has(route.path)) map.set(route.path, route);
        continue;
      }
      this.dynamicRouteOrder.set(route, dynamicIndex++);
      const segment = firstLiteralRouteSegment(route.path);
      if (route.isApi) {
        if (segment == null) this.dynamicApiCatchAll.push(route);
        else {
          let bucket = this.dynamicApiRoutesBySegment.get(segment);
          if (!bucket) {
            bucket = [];
            this.dynamicApiRoutesBySegment.set(segment, bucket);
          }
          bucket.push(route);
        }
      } else if (segment == null) {
        this.dynamicPageCatchAll.push(route);
      } else {
        let bucket = this.dynamicPageRoutesBySegment.get(segment);
        if (!bucket) {
          bucket = [];
          this.dynamicPageRoutesBySegment.set(segment, bucket);
        }
        bucket.push(route);
      }
    }
  }

  /**
   * 只扫描与 pathname 首段相关的动态路由，再与兜底桶按原特异性顺序归并。
   */
  private dynamicRoutesForPath(pathname: string, isApi: boolean): Route[] {
    const bySegment = isApi
      ? this.dynamicApiRoutesBySegment
      : this.dynamicPageRoutesBySegment;
    const catchAll = isApi ? this.dynamicApiCatchAll : this.dynamicPageCatchAll;
    const first = firstPathSegment(pathname);
    const bucket = first ? (bySegment.get(first) ?? []) : [];
    return mergeByAscendingIndex(
      bucket,
      catchAll,
      (route) => this.dynamicRouteOrder.get(route) ?? 0,
    );
  }

  /**
   * 匹配 API 路由
   */
  private async matchApiRoute(
    pathname: string,
    method?: string,
  ): Promise<RouteMatch | null> {
    const staticApi = this.staticApiRoutes.get(pathname);
    if (staticApi) {
      const matched = await this.matchApiHandlers(
        staticApi,
        {},
        pathname,
        method,
      );
      if (matched) return matched;
    }

    for (const route of this.dynamicRoutesForPath(pathname, true)) {
      const match = this.matchRoute(route, pathname);
      if (match) {
        const matched = await this.matchApiHandlers(
          route,
          match.params,
          pathname,
          method,
        );
        if (matched) return matched;
      }
    }

    return null;
  }

  /**
   * 按 API 模式加载并筛选 handlers；restful 下方法不匹配时返回 null，以便继续下一条路由。
   */
  private async matchApiHandlers(
    route: Route,
    params: Record<string, string>,
    pathname: string,
    method?: string,
  ): Promise<RouteMatch | null> {
    const handlers = await this.loadApiHandlers(route.fullPath);
    if (!handlers) return null;

    if (this.options.apiMode === "restful") {
      if (method && handlers[method.toUpperCase()]) {
        return {
          route,
          params,
          query: {},
          fullPath: pathname,
          isApi: true,
          meta: route.meta || {},
          handlers: {
            [method.toUpperCase()]: handlers[method.toUpperCase()],
          },
        };
      }
      return null;
    }

    return {
      route,
      params,
      query: {},
      fullPath: pathname,
      isApi: true,
      meta: route.meta || {},
      handlers,
    };
  }

  /**
   * 匹配单个路由
   */
  private matchRoute(
    route: Route,
    pathname: string,
  ): { params: Record<string, string> } | null {
    const prep = route.matchPrep ?? null;
    const params = matchRoutePattern(route.path, pathname, route.type, prep);
    return params !== null ? { params } : null;
  }

  /**
   * 加载 API 处理函数
   */
  private async loadApiHandlers(
    filePath: string,
  ): Promise<
    | Record<
      string,
      (request: Request, context?: any) => Promise<Response> | Response
    >
    | null
  > {
    if (this.apiHandlersCache.has(filePath)) {
      return this.apiHandlersCache.get(filePath)!;
    }

    try {
      const module = await this.importModule(filePath);

      if (this.options.apiMode === "restful") {
        const handlers: Record<
          string,
          (request: Request, context?: any) => Promise<Response> | Response
        > = {};

        const httpMethods = [
          "GET",
          "POST",
          "PUT",
          "DELETE",
          "PATCH",
          "HEAD",
          "OPTIONS",
        ];

        for (const method of httpMethods) {
          if (typeof module[method] === "function") {
            handlers[method] = module[method];
          }
        }

        const restfulResult = Object.keys(handlers).length > 0
          ? handlers
          : null;
        this.apiHandlersCache.set(filePath, restfulResult);
        return restfulResult;
      } else {
        const handlers: Record<
          string,
          (request: Request, context?: any) => Promise<Response> | Response
        > = {};

        const excludeNames = [
          "default",
          "GET",
          "POST",
          "PUT",
          "DELETE",
          "PATCH",
        ];

        for (const [name, value] of Object.entries(module)) {
          if (
            !excludeNames.includes(name) &&
            typeof value === "function"
          ) {
            handlers[name] = value as (
              request: Request,
              context?: any,
            ) => Promise<Response> | Response;
          }
        }

        const actionResult = Object.keys(handlers).length > 0 ? handlers : null;
        this.apiHandlersCache.set(filePath, actionResult);
        return actionResult;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        $tr(
          "error.loadApiHandlerFailed",
          { filePath, message },
          this.options.lang,
        ),
      );
      return null;
    }
  }

  /**
   * 导入模块
   */
  private async importModule(filePath: string): Promise<any> {
    let moduleUrl: string;
    if (filePath.startsWith("file://")) {
      moduleUrl = filePath;
    } else if (filePath.startsWith("/") || filePath.match(/^[A-Za-z]:/)) {
      moduleUrl = `file://${filePath}`;
    } else {
      moduleUrl = `file://${cwd()}/${filePath}`;
    }

    return await import(moduleUrl);
  }
}

// ============================================================================
// 工厂函数
// ============================================================================

/**
 * 创建路由器实例
 * @param options 路由配置选项
 * @returns 路由器实例
 */
export function createRouter(options: RouterOptions): Router {
  return new Router(options);
}

// ============================================================================
// 辅助函数
// ============================================================================

/**
 * 创建重定向响应
 * @param destination 目标路径
 * @param statusCode 状态码
 * @returns 响应对象
 */
export function createRedirectResponse(
  destination: string,
  statusCode: 301 | 302 | 303 | 307 | 308 = 302,
): Response {
  return new Response(null, {
    status: statusCode,
    headers: {
      Location: destination,
    },
  });
}

/**
 * 创建 JSON 响应
 * @param data 数据
 * @param status 状态码
 * @returns 响应对象
 */
export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

/**
 * 创建 HTML 响应
 * @param html HTML 内容
 * @param status 状态码
 * @returns 响应对象
 */
export function html(htmlContent: string, status = 200): Response {
  return new Response(htmlContent, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
    },
  });
}

/**
 * 创建 404 响应
 * @param message 错误消息
 * @returns 响应对象
 */
export function notFound(message = "Not Found"): Response {
  return new Response(message, {
    status: 404,
    headers: {
      "Content-Type": "text/plain",
    },
  });
}

// ============================================================================
// 导出类型
// ============================================================================

export type {
  MiddlewareContext as ServerMiddlewareContext,
  MiddlewareFunction as ServerMiddlewareFunction,
  RedirectConfig as ServerRedirectConfig,
  RouteMeta as ServerRouteMeta,
};
