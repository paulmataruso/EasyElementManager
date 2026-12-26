// Bundled gear photos are imported as URLs (Vite asset handling).
declare module '*.webp' {
  const src: string
  export default src
}
declare module '*.jpg' {
  const src: string
  export default src
}
