// Thin typed client for the EasyElementManager backend.

export class ApiError extends Error {
  status: number
  details: any
  constructor(message: string, status: number, details?: any) {
    super(message)
    this.status = status
    this.details = details
  }
}

let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

// ------------------------------------------------------------------ device scope
// The app is mounted at /d/<device>/; every device-scoped call names the device.
let device: string | null = null
export function setDevice(id: string | null) {
  device = id
}
export function getDevice() {
  return device
}
const isPublic = (url: string) => url.startsWith('/api/auth') || url.startsWith('/api/devices')
/** Append ?device= to URLs that cannot carry a header (downloads, websockets). */
export function withDevice(url: string) {
  if (!device || isPublic(url)) return url
  return url + (url.includes('?') ? '&' : '?') + 'device=' + encodeURIComponent(device)
}
/** Full URL of the landing page (outside the device app's router basename). */
export const LANDING = '/'

async function request<T>(method: string, url: string, body?: any, opts: { raw?: boolean } = {}): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: {} }
  if (device && url.startsWith('/api/') && !isPublic(url)) (init.headers as any)['X-Device'] = device
  if (body instanceof FormData) {
    init.body = body
  } else if (body !== undefined) {
    ;(init.headers as any)['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const r = await fetch(url, init)
  if (r.status === 401 && !isPublic(url)) {
    onUnauthorized?.()
    throw new ApiError('not logged in', 401)
  }
  if (opts.raw) {
    if (!r.ok) throw new ApiError(await r.text(), r.status)
    return r as any
  }
  const text = await r.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!r.ok) {
    const msg = (data && (data.error || data.detail)) || r.statusText || `HTTP ${r.status}`
    throw new ApiError(typeof msg === 'string' ? msg : JSON.stringify(msg), r.status, data?.details)
  }
  return data as T
}

export const api = {
  get: <T = any>(url: string) => request<T>('GET', url),
  post: <T = any>(url: string, body?: any) => request<T>('POST', url, body ?? {}),
  put: <T = any>(url: string, body?: any) => request<T>('PUT', url, body ?? {}),
  patch: <T = any>(url: string, body?: any) => request<T>('PATCH', url, body ?? {}),
  del: <T = any>(url: string) => request<T>('DELETE', url),
  upload: <T = any>(url: string, form: FormData) => request<T>('POST', url, form),
}

export const q = (params: Record<string, any>) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&')

// ------------------------------------------------------------------ types
export type TypeDef = {
  kind: 'string' | 'int' | 'float' | 'boolean' | 'enum' | 'struct' | 'moRef' | 'sequence' | 'password' | 'empty' | 'void'
  base?: string
  ranges?: [number | null, number | null][]
  length?: [number | null, number | null]
  unit?: string
  ref?: string
  mim?: string
  of?: TypeDef
  minLength?: number
  maxLength?: number
  default?: string
  derived?: string
  pattern?: string
  patternText?: string
  typeDescription?: string
}

export type AttrDef = {
  name: string
  description?: string
  type: TypeDef
  readOnly?: boolean
  mandatory?: boolean
  restricted?: boolean
  key?: boolean
  isNillable?: boolean
  noNotification?: boolean
  deprecated?: boolean
  obsolete?: boolean
  statusInformation?: string
  dependencies?: string
  disturbances?: string
  takesEffect?: string
  precondition?: string
  sideEffects?: string
  specification?: string
  preliminary?: boolean
  unit?: string
}

export type ActionDef = {
  name: string
  description: string
  params: { name: string; description: string; type: TypeDef; optional?: boolean }[]
  returns: TypeDef
  disturbances?: string
  precondition?: string
  dependencies?: string
  specification?: string
  statusInformation?: string
  deprecated?: boolean
  preliminary?: boolean
  raises?: string[]
}

/** A model validation rule, as a sentence; attrs are the attributes it tests. */
export type RuleDef = { text: string; attrs?: string[]; pattern?: string }

export type EnumMember = { name: string; value: string; description: string; deprecated?: boolean; preliminary?: boolean; obsolete?: boolean; statusInformation?: string; specification?: string }

export type ClassDef = {
  id: string
  name: string
  mim: string
  description: string
  systemCreated?: boolean
  root?: boolean
  deprecated?: boolean
  preliminary?: boolean
  obsolete?: boolean
  statusInformation?: string
  specification?: string
  rules?: RuleDef[]
  key: string
  attributes: AttrDef[]
  actions: ActionDef[]
}

export type ChildRel = { class: string; name: string; min: number; max: number | null; canCreate: boolean; canDelete: boolean }

export type Mom = {
  version: string
  mims: Record<string, { name: string; namespace: string; version: string; release: string; correction: string; description?: string }>
  mim_alias: Record<string, string>
  classes: Record<string, ClassDef>
  by_name: Record<string, string[]>
  children: Record<string, ChildRel[]>
  parents: Record<string, string[]>
  enums: Record<string, { name: string; mim: string; description: string; members: EnumMember[] }>
  structs: Record<string, { name: string; mim: string; description: string; members: { name: string; description: string; type: TypeDef; mandatory?: boolean; isNillable?: boolean; key?: boolean }[] }>
}

export type MoData = {
  dn: string
  class: string
  q: string
  mim: string
  attributes: Record<string, any>
  children: { class: string; q: string | null; id: string }[]
  ts: number
}

export type Change = { op: 'set' | 'create' | 'delete'; dn: string; attrs?: Record<string, any>; note?: string }

export type Row = { dn: string; attributes: Record<string, any> }
