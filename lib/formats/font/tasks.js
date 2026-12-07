/** Font metadata can contain large compressed tables and repeated names. */
import { parseFontInfo, sniffFontFormat } from './parse.js'
import { suffixOf } from '../../kinds.js'

/** Run parsing off the Host thread; an unreadable font still keeps its format. */
export function metadata(bytes, { path }) {
  return { format: sniffFontFormat(bytes) ?? suffixOf(path), info: parseFontInfo(bytes) ?? {} }
}
