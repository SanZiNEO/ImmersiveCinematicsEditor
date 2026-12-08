import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  // 以 packages/webui 为项目根：入口是 packages/webui/index.html，
  // 构建产物稳定输出到 packages/webui/dist/，与进程 cwd 无关。
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [vue()],
  server: {
    port: 5173,
  },
})
