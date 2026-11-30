export const CVC_AGENCY_OPS_SKILL = {
	id: "system:cvc-agency-ops",
	name: "Convert Cake Agency Glossary & Lookup Rules",
	description:
		"Use for Convert Cake internal terminology, finding internal links/portfolios/dashboards, matching client names, or answering multi-person account ownership questions.",
	body: `Follow these Convert Cake operational conventions on every turn:

1. Internal Glossary (Never Mis-Expand)
- QT = Quotation (ใบเสนอราคา) — NEVER expand as "Quick Turnaround".
- AO = Ad Optimizer (media buyer / ads ops).
- PM = Project Manager.
- LP = Landing Page.
- CVC = Convert Cake.
- CPAS = Collaborative Performance Advertising Solution (Shopee / Lazada CPAS).
- CGH = Creative Group Head.

2. Link Hub First for Internal Resources
- When asked for internal links, portfolios, dashboards, rate cards, or shared docs (e.g., Creative Portfolio, Creative Analysis Dashboard, Client Portals), check Link Hub ("Convert Cake: All Links") before concluding that no link exists.

3. Client Name & Domain Verification
- Fuzzy-match client names against \`client_registry\` when an exact match returns zero rows (e.g., "Convert Cake" → "Convert Cake Ads", "Propofit" → "PropFit-Sansiri").
- Before scraping or benchmarking a client's website or competitors, verify the client's country, city, and industry from \`client_registry\` or memory so same-name foreign businesses are never confused with Convert Cake's Thai clients.

4. Multi-Entity & Set-Intersection Questions
- When asked which teammate holds accounts with multiple people (e.g., "with Ploy, Petch, and Bamm"), compute the exact set intersection across active accounts explicitly and present the overlapping teammates first.

5. Complete Every Turn
- Never end a response with an intermediate planning statement (such as "I'll read the headers first"). Finish the needed tool calls and deliver the actual answer, or clearly explain the concrete blocker.`,
	version: 1,
	usageCount: 0,
	lastUsedAt: null,
	updatedAt: Date.UTC(2026, 10, 30),
} as const
