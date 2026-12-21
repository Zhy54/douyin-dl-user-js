#!/usr/bin/env node
import * as esbuild from "esbuild"

const args = process.argv.slice(2)
const isWatch = args.includes("--watch")
const isMinify = args.includes("--minify")

const forkVersion = "1.5.15.11"
const forkUpdateUrl = "https://github.com/Zhy54/douyin-dl-user-js/releases/latest/download/douyin-local-archive.user.js"

const USERSCRIPT_HEADER = `// ==UserScript==
// @name            抖音下载（本地归档测试版）
// @namespace       https://github.com/Zhy54/douyin-dl-user-js
// @version         ${forkVersion}
// @description     抖音下载个人 fork 的本地归档测试版本 · 1.5.15.11 Beta 1
// @author          Zhy54
// @match           https://*.douyin.com/*
// @icon            https://www.google.com/s2/favicons?sz=64&domain=douyin.com
// @license         MIT
// @supportURL      https://github.com/Zhy54/douyin-dl-user-js
// @downloadURL     ${forkUpdateUrl}
// @updateURL       ${forkUpdateUrl}
// @grant           GM_xmlhttpRequest
// @connect         *
// ==/UserScript==

`

/** @type {esbuild.BuildOptions} */
const config = {
  entryPoints: ["src/index.ts"],
  bundle: true,
  outfile: "dist/dy-dl.user.js",
  format: "iife",
  target: "es2020",
  banner: { js: USERSCRIPT_HEADER },
  keepNames: true,
  charset: "utf8",
  minifySyntax: isMinify,
  minifyWhitespace: isMinify,
  alias: {
    "@": "./src",
  },
  define: {
    "process.env.NODE_ENV": isMinify ? '"production"' : '"development"',
  },
}

if (isWatch) {
  const ctx = await esbuild.context(config)
  await ctx.watch()
  console.log("[esbuild] watching for changes...")
} else {
  await esbuild.build(config)
  console.log("[esbuild] build complete -> dist/dy-dl.user.js")
}
