---
name: ae-native
description: Turn an approved design into a native AI B-Roll Assistant scene in After Effects. Resolve editable layer structure, pivots, shape reveals, counters and compositing with the host's actual vocabulary.
---

## Editable structure

Build back to front. Name editable text and shapes for their role. A `null` groups spatial movement; child positions are parent-local. Key the visible children for a group fade. Choose text faces deliberately: set a PostScript name for significant type. Use the supplied installed choices when available. A missing font can substitute; leave space for different glyph widths.

## Bar pivots

Choose pivots from the geometry. For a 240 px wide centred rectangle that grows to the right, use `anchor = [-120, 0]`, place `position` at the intended left edge and key X scale while holding Y at 100. With centred pivots the bars grow both ways; identical left-edge positions and proportional final widths preserve a comparison. Keep text outside that scaled group unless stretching the glyphs is intentional.

## Graph and mask reveals

An open stroked `path` draws straight segments between layer-local points. Reveal a trend using successive segments or markers at the measured observations. A closed `mask` crops and travels with its layer. For a separate reveal, animate transforms or segment opacity. The contract has static vertices and masks; it cannot animate Trim Paths or track mattes.

## Measured trends

On a rising bar chart, a new bar growing alone from zero can appear lower than the previous month and tell the opposite story mid-shot. Fade in complete, correctly sized bars with their labels, or grow all bars with one shared proportion. Check ordering throughout the reveal.

## Counters

For a numeric readout put `counter` on one text layer with `from,to,start,end,decimals,prefix,suffix`. The host builds a native Source Text expression. Reserve room for the longest formatted value and ensure the settled value is visible before the cut. This counter eases between two endpoints; for a series with observed intermediate values, place independent labels or marks rather than implying measurements from the interpolated count.

For one changing number in one position, use a single text layer throughout, including the settled value. If two separate endpoint labels are essential, put them in separate positions or switch their visibility at one frame boundary. A crossfade at the same position briefly superimposes the digits.

## Depth

Where footage obscures text, a local outline or backing can restore contrast. Native `effects` offers `shadow` (amount sets softness) and `blur` (blurriness). Shadow angle, distance and opacity are fixed by the host. Allow for soft edges at the largest pose.
