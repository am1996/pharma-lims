import type { Response } from 'express'
import { z } from 'zod'
import { db } from './db.js'

export function nextSequenceCode(table: string, col: string, prefix: string): string {
  const year = new Date().getFullYear()
  const pattern = `${prefix}-${year}-%`
  const rows = db
    .prepare(`SELECT ${col} as code FROM ${table} WHERE ${col} LIKE ?`)
    .all(pattern) as Array<{ code: string }>
  let maxNum = 0
  for (const r of rows) {
    const parts = r.code.split('-')
    const n = Number.parseInt(parts[parts.length - 1] || '0', 10)
    if (!Number.isNaN(n) && n > maxNum) maxNum = n
  }
  const pad = prefix === 'SMP' || prefix === 'COA' || prefix === 'EMR' ? 4 : 3
  return `${prefix}-${year}-${String(maxNum + 1).padStart(pad, '0')}`
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10)
}

export function addDaysIso(isoDate: string, days: number): string {
  const base = isoDate.slice(0, 10)
  const d = new Date(`${base}T00:00:00.000Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function handleError(res: Response, err: unknown): void {
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') })
    return
  }
  const message = err instanceof Error ? err.message : 'Internal server error'
  console.error('[API Error]', err)
  res.status(500).json({ error: message })
}

// ==================== SAFE ARITHMETIC FORMULA EVALUATOR (NO eval/Function) ====================

type Token =
  | { type: 'NUMBER'; value: number }
  | { type: 'IDENT'; value: string }
  | { type: 'OP'; value: '+' | '-' | '*' | '/' }
  | { type: 'LPAREN' }
  | { type: 'RPAREN' }
  | { type: 'COMMA' }

function tokenizeFormula(expr: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN' })
      i++
      continue
    }
    if (ch === ',') {
      tokens.push({ type: 'COMMA' })
      i++
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/') {
      tokens.push({ type: 'OP', value: ch })
      i++
      continue
    }
    if (/[0-9.]/.test(ch)) {
      let start = i
      let dots = 0
      while (i < expr.length && /[0-9.]/.test(expr[i])) {
        if (expr[i] === '.') dots++
        i++
      }
      if (dots > 1) throw new Error(`Invalid numeric literal in formula: ${expr.slice(start, i)}`)
      const num = Number.parseFloat(expr.slice(start, i))
      if (Number.isNaN(num)) throw new Error(`Invalid number in formula`)
      tokens.push({ type: 'NUMBER', value: num })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let start = i
      while (i < expr.length && /[A-Za-z0-9_-]/.test(expr[i])) {
        // Stop before '-' if it's a subtraction operator (e.g., A-B) — allow only [A-Za-z0-9_] in identifiers
        if (expr[i] === '-') break
        i++
      }
      tokens.push({ type: 'IDENT', value: expr.slice(start, i) })
      continue
    }
    throw new Error(`Unsupported character "${ch}" in formula expression.`)
  }
  return tokens
}

export function evaluateSafeFormula(formula: string, variables: Record<string, number>): number {
  const tokens = tokenizeFormula(formula)
  let pos = 0

  function peek(): Token | undefined {
    return tokens[pos]
  }
  function consume(): Token {
    return tokens[pos++]
  }

  function parseExpression(): number {
    let left = parseTerm()
    while (true) {
      const t = peek()
      if (t?.type === 'OP' && (t.value === '+' || t.value === '-')) {
        consume()
        const right = parseTerm()
        left = t.value === '+' ? left + right : left - right
      } else {
        break
      }
    }
    return left
  }

  function parseTerm(): number {
    let left = parseUnary()
    while (true) {
      const t = peek()
      if (t?.type === 'OP' && (t.value === '*' || t.value === '/')) {
        consume()
        const right = parseUnary()
        if (t.value === '/') {
          if (right === 0) throw new Error('Division by zero in calculated MIC formula.')
          left = left / right
        } else {
          left = left * right
        }
      } else {
        break
      }
    }
    return left
  }

  function parseUnary(): number {
    const t = peek()
    if (t?.type === 'OP' && (t.value === '+' || t.value === '-')) {
      consume()
      const val = parseUnary()
      return t.value === '-' ? -val : val
    }
    return parsePrimary()
  }

  function parsePrimary(): number {
    const t = peek()
    if (!t) throw new Error('Unexpected end of formula expression.')

    if (t.type === 'NUMBER') {
      consume()
      return t.value
    }

    if (t.type === 'IDENT') {
      consume()
      if (peek()?.type === 'LPAREN') {
        // Function call
        consume() // '('
        const args: number[] = []
        if (peek()?.type !== 'RPAREN') {
          args.push(parseExpression())
          while (peek()?.type === 'COMMA') {
            consume()
            args.push(parseExpression())
          }
        }
        if (peek()?.type !== 'RPAREN') throw new Error(`Missing closing parenthesis in ${t.value}()`)
        consume() // ')'

        const fn = t.value.toUpperCase()
        if (args.length === 0) throw new Error(`Function ${fn}() requires at least one argument.`)
        switch (fn) {
          case 'SUM':
            return args.reduce((acc, v) => acc + v, 0)
          case 'AVG':
            return args.reduce((acc, v) => acc + v, 0) / args.length
          case 'MIN':
            return Math.min(...args)
          case 'MAX':
            return Math.max(...args)
          case 'ABS':
            return Math.abs(args[0])
          case 'ROUND': {
            const decimals = args.length > 1 ? Math.round(args[1]) : 0
            const factor = 10 ** decimals
            return Math.round(args[0] * factor) / factor
          }
          default:
            throw new Error(`Unsupported formula function: ${fn}`)
        }
      }

      if (!(t.value in variables)) {
        throw new Error(`Missing prerequisite MIC variable: ${t.value}`)
      }
      return variables[t.value]
    }

    if (t.type === 'LPAREN') {
      consume()
      const val = parseExpression()
      if (peek()?.type !== 'RPAREN') throw new Error('Missing closing parenthesis in formula.')
      consume()
      return val
    }

    throw new Error(`Unexpected token in formula expression.`)
  }

  const result = parseExpression()
  if (pos !== tokens.length) {
    throw new Error('Unexpected trailing tokens in formula expression.')
  }
  if (!Number.isFinite(result)) {
    throw new Error('Formula evaluated to non-finite number.')
  }
  return Math.round(result * 100) / 100
}
