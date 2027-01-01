import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv, minify, type Plugin } from 'vite'

// 构建时安全剥离 <script> 外部的 HTML 注释并压缩 JS 内联脚本，避免误伤脚本内字面量或换行模板
function minifyIndexHtml(): Plugin {
  return {
    name: 'minify-index-html',
    apply: 'build',
    async transformIndexHtml(html: string) {
      const stripHtmlChunk = (chunk: string) =>
        chunk.replace(/<!--[\s\S]*?-->/g, '').replace(/\n\s*\n+/g, '\n')
      const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi
      let out = ''
      let last = 0
      for (let m; (m = re.exec(html)); ) {
        out += stripHtmlChunk(html.slice(last, m.index))
        const attrs = m[1] ?? ''
        const body = m[2] ?? ''
        const isExternal = /(?:^|\s)src\s*=/i.test(attrs)
        const typeMatch = /(?:^|\s)type\s*=\s*["']?([^\s"'>]+)/i.exec(attrs)
        const scriptType = (typeMatch?.[1] ?? '').toLowerCase()
        const isJsType =
          !scriptType ||
          scriptType === 'text/javascript' ||
          scriptType === 'application/javascript' ||
          scriptType === 'module'

        if (isExternal || !isJsType || !body.trim()) {
          out += m[0]
        } else {
          try {
            const res = await minify('inline.js', body, {})
            const errors = (res as { errors?: unknown[] }).errors
            if (res.code && (!Array.isArray(errors) || errors.length === 0)) {
              out += `<script${attrs}>${res.code.trim()}</script>`
            } else {
              out += m[0]
            }
          } catch {
            out += m[0]
          }
        }
        last = m.index + m[0].length
      }
      return out + stripHtmlChunk(html.slice(last))
    },
  }
}

// CF-Server-Monitor 主题：产物必须是根目录 index.html + assets/
// 本地联调可通过 .env.local 或环境变量指定 VITE_API_TARGET（默认本地 Worker http://127.0.0.1:8787）
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiTarget = env.VITE_API_TARGET || 'http://127.0.0.1:8787'

  const proxy = {
    '/api': { target: apiTarget, changeOrigin: true, ws: true },
    '/flags': { target: apiTarget, changeOrigin: true },
    '/os-icons': { target: apiTarget, changeOrigin: true },
  }

  return {
    plugins: [react(), tailwindcss(), minifyIndexHtml()],
    base: '/',
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    server: { proxy },
    preview: { proxy },
    build: {
      outDir: 'dist',
      assetsDir: 'assets',
      emptyOutDir: true,
    },
  }
})
