import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 萤火 AI 对话优先前端开发服务器。
// /api 代理到本地 Fastify 控制面（默认 127.0.0.1:8787）。
// SSE（GET /api/v1/threads/:id/events）走同一代理：http-proxy 默认流式转发，
// 不做缓冲；同时显式关闭代理层可能的压缩干预，保证事件实时到达。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        // 与后端默认端口一致；如 .env 修改了 PORT，可用 FIREFLY_DEV_API 覆盖。
        target: process.env.FIREFLY_DEV_API ?? 'http://127.0.0.1:8787',
        changeOrigin: false,
        // SSE 长连接：禁用代理超时导致的提前断开
        timeout: 0,
        proxyTimeout: 0,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            // 声明不接受压缩，避免中间层对 text/event-stream 做缓冲压缩
            proxyReq.setHeader('accept-encoding', 'identity');
          });
        },
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          // antd 与设计系统单独分包，业务代码变更不触动长缓存 vendor。
          antd: ['antd', '@ant-design/icons'],
          react: ['react', 'react-dom', 'react-router-dom'],
        },
      },
    },
  },
});
