// Settings' Telegram help names exactly the commands the bot's own /help lists (cloudflare/src/lib/telegramLang.ts).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const bot = read('../../cloudflare/src/lib/telegramLang.ts')
const list = bot.slice(bot.indexOf('export const TELEGRAM_COMMANDS'), bot.indexOf('\n]\n', bot.indexOf('export const TELEGRAM_COMMANDS')))
const answered = [...list.matchAll(/command: '(\/[a-z]+)'/g)].map((match) => match[1])
assert.ok(answered.length >= 9, 'the bot list was read')

const settings = read('../src/components/utils-settings/Settings.tsx')
const line = settings.split('\n').find((text) => text.includes("t('telegram_help_commands_desc')"))
assert.ok(line, 'the help line stays')
assert.deepEqual([...line!.matchAll(/<code>(\/[a-z]+)<\/code>/g)].map((match) => match[1]), answered)
console.log('telegramHelpCommands: ok')
