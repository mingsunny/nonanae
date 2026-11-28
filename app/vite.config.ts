/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    // Node 25부터 메서드 없는 전역 localStorage가 기본으로 켜져서 jsdom의 localStorage를 가린다.
    // 테스트 프로세스에서는 Node 쪽 Web Storage를 꺼서 jsdom 것을 쓰게 한다.
    execArgv: ['--no-experimental-webstorage'],
  },
})
