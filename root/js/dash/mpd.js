export async function fetchAndParseMpd(mpdUrl) {
    const res = await fetch(mpdUrl);
    if (!res.ok) throw new Error(`Failed to fetch MPD from ${mpdUrl}`);

    const xmlText = await res.text();
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xmlText, "application/xml");

    const parserError = xmlDoc.querySelector("parsererror");
    if (parserError) throw new Error("MPD XML parse error");

    return xmlDoc;
}

// Playback geometry from the SegmentTimeline: segment count, frames per
// segment, fps and total duration. Falls back to sane defaults.
export function extractMpdInfo(xmlDoc) {
    const ns = "urn:mpeg:dash:schema:mpd:2011";
    const info = { segCount: 1, framesPerSeg: 30, fps: 30, durationS: 1 };

    const templates = xmlDoc.getElementsByTagNameNS(ns, "SegmentTemplate");
    if (!templates.length) return info;

    const tpl = templates[0];
    const timescale = parseInt(tpl.getAttribute("timescale") || "30", 10);
    info.fps = timescale;

    const timeline = tpl.getElementsByTagNameNS(ns, "SegmentTimeline");
    let totalUnits = 0, segCount = 0;
    if (timeline.length) {
        for (const S of timeline[0].getElementsByTagNameNS(ns, "S")) {
            const d = parseInt(S.getAttribute("d") || "0", 10);
            const r = parseInt(S.getAttribute("r") || "0", 10) + 1; // r = repeat count
            totalUnits += d * r;
            segCount += r;
        }
    }
    if (segCount > 0) {
        info.segCount = segCount;
        info.framesPerSeg = Math.round(totalUnits / segCount);
        info.durationS = totalUnits / timescale;
    }
    return info;
}

export function extractBandwidthFromMpd(xmlDoc) {
    const ns = "urn:mpeg:dash:schema:mpd:2011";
    const adaptationSets = xmlDoc.getElementsByTagNameNS(ns, "AdaptationSet");

    const result = [];

    for (const adaptationSet of adaptationSets) {
        const representations = adaptationSet.getElementsByTagNameNS(ns, "Representation");
        const bandwidths = [];

        for (const rep of representations) {
            const bw = rep.getAttribute("bandwidth");
            if (bw !== null) {
                bandwidths.push(parseInt(bw, 10));
            }
        }

        result.push(bandwidths);
    }

    return result;
}