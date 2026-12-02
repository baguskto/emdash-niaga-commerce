/**
 * Buyer text as courier APIs accept it. Checkout takes names, addresses and notes as typed, and buyers paste from
 * chats: "<b>VIP</b>", "<br>", emoji, zero-width joiners. Biteship refused such an order with HTTP 406 (FaRaQueen audit
 * M8), so core cleans every text before it reaches a shipping provider. The order itself keeps what the buyer typed.
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Emoji and pictographs, their modifiers and joiners, keycaps and flag letters. Letters with accents stay. */
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{1F1E6}-\u{1F1FF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu;
const CONTROL = /[\u{0000}-\u{001F}\u{007F}-\u{009F}\u{200B}\u{200C}\u{2028}\u{2029}\u{FEFF}]/gu;

export function cleanCourierText(input: string | null | undefined): string {
	if (!input) return "";
	return String(input)
		.replace(/<\s*br\s*\/?>/gi, " ")
		.replace(/<\/?[a-z][^<>]*>/gi, " ")
		.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
			if (e[0] === "#") {
				const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
				return Number.isFinite(code) && code > 31 && code < 0x10ffff ? String.fromCodePoint(code) : " ";
			}
			return ENTITIES[e.toLowerCase()] ?? m;
		})
		.replace(EMOJI, " ")
		.replace(CONTROL, " ")
		.replace(/[<>]/g, " ")
		.replace(/\s+/g, " ")
		.replace(/\s+([,.)])/g, "$1")
		.trim();
}

/** True when the courier would receive something different from what is stored, so the admin can see it before booking. */
export const needsCleaning = (input: string | null | undefined) => !!input && cleanCourierText(input) !== String(input).replace(/\s+/g, " ").trim();
