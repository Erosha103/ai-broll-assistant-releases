"use strict";

// Read-only, frame-based summary of a montage plan. AE out points are exclusive.
const { DURATION_RANGES } = require("./broll-plan-contract");

function validFrame(value) {
  return Number.isSafeInteger(value);
}

function intervalsFor(plan, totalFrames) {
  if (!Array.isArray(plan && plan.suggestions)) return [];
  const result = [];
  for (let index = 0; index < plan.suggestions.length; index += 1) {
    const item = plan.suggestions[index];
    if (!item || item.materialType === 'none' || !validFrame(item.startFrame) || !validFrame(item.endFrame) ||
        item.endFrame <= item.startFrame) continue;
    const startFrame = Math.max(0, Math.min(totalFrames, item.startFrame));
    const endFrame = Math.max(0, Math.min(totalFrames, item.endFrame));
    if (endFrame <= startFrame) continue;
    result.push({
      id: typeof item.id === "string" ? item.id : `item_${index + 1}`,
      startFrame, endFrame,
      inserted: item.insertion && item.insertion.status === "inserted"
    });
  }
  return result.sort((a, b) => a.startFrame - b.startFrame ||
    a.endFrame - b.endFrame || a.id.localeCompare(b.id));
}

function summarize(intervals, totalFrames, frameDuration, durationSeconds) {
  const uncoveredIntervals = [];
  let coveredFrames = 0;
  let cursor = 0;
  let mergedEnd = 0;

  function gap(startFrame, endFrame) {
    uncoveredIntervals.push({
      startFrame, endFrame,
      startSeconds: startFrame * frameDuration,
      endSeconds: endFrame * frameDuration
    });
  }

  for (const interval of intervals) {
    if (interval.startFrame > mergedEnd) {
      if (mergedEnd < interval.startFrame) gap(mergedEnd, interval.startFrame);
      coveredFrames += mergedEnd - cursor;
      cursor = interval.startFrame;
      mergedEnd = interval.endFrame;
    } else if (interval.endFrame > mergedEnd) {
      mergedEnd = interval.endFrame;
    }
  }
  coveredFrames += mergedEnd - cursor;
  if (mergedEnd < totalFrames) gap(mergedEnd, totalFrames);

  // AE can report a composition duration that ends partway through a frame.
  // An insert cannot cover that tail with a complete frame, but it must remain
  // visible in the coverage report rather than rounding the plan up to 100%.
  const tailStart = totalFrames * frameDuration;
  if (durationSeconds - tailStart > Math.max(1e-9, frameDuration * 1e-7)) {
    const last = uncoveredIntervals[uncoveredIntervals.length - 1];
    if (last && last.endFrame === totalFrames) {
      last.endFrame = totalFrames + 1;
      last.endSeconds = durationSeconds;
      last.partialFrame = true;
    } else {
      uncoveredIntervals.push({
        startFrame: totalFrames,
        endFrame: totalFrames + 1,
        startSeconds: tailStart,
        endSeconds: durationSeconds,
        partialFrame: true
      });
    }
  }

  const coveredSeconds = coveredFrames * frameDuration;
  const complete = durationSeconds - coveredSeconds <= Math.max(1e-9, frameDuration * 1e-7);
  return {
    percent: durationSeconds > 0 ? Math.min(complete ? 100 : 99.9,
      Math.round(coveredSeconds * 1000 / durationSeconds) / 10) : 0,
    coveredFrames,
    uncoveredIntervals
  };
}

function calculatePlanCoverage(plan) {
  const composition = plan && ((plan.snapshot && plan.snapshot.composition) || plan.composition);
  const durationSeconds = composition && composition.durationSeconds;
  const frameDuration = composition && composition.frameDuration;
  const validTimeBase = Number.isFinite(durationSeconds) && durationSeconds > 0 &&
    Number.isFinite(frameDuration) && frameDuration > 0;
  const frameCount = validTimeBase ? Math.floor(durationSeconds / frameDuration + 1e-7) : 0;
  const totalFrames = validFrame(frameCount) && frameCount >= 0 ? frameCount : 0;
  const secondsPerFrame = validTimeBase ? frameDuration : 0;
  const intervals = intervalsFor(plan, totalFrames);
  const preferredRange = plan && plan.settings && DURATION_RANGES[plan.settings.duration];
  const preferredMaximumSeconds = preferredRange ? preferredRange[1] : null;

  const overlaps = [];
  for (let index = 0; index < intervals.length; index += 1) {
    const first = intervals[index];
    for (let next = index + 1; next < intervals.length; next += 1) {
      const second = intervals[next];
      if (second.startFrame >= first.endFrame) break;
      overlaps.push({
        firstId: first.id,
        secondId: second.id,
        startFrame: second.startFrame,
        endFrame: Math.min(first.endFrame, second.endFrame)
      });
    }
  }

  const longShots = preferredMaximumSeconds === null ? [] : intervals
    .filter(interval => (interval.endFrame - interval.startFrame) * secondsPerFrame >
      preferredMaximumSeconds + secondsPerFrame * 1e-7)
    .map(interval => ({
      suggestionId: interval.id,
      durationSeconds: (interval.endFrame - interval.startFrame) * secondsPerFrame,
      preferredMaximumSeconds
    }));

  return {
    planned: summarize(intervals, totalFrames, secondsPerFrame, validTimeBase ? durationSeconds : 0),
    actual: summarize(intervals.filter(interval => interval.inserted), totalFrames,
      secondsPerFrame, validTimeBase ? durationSeconds : 0),
    overlaps,
    longShots
  };
}

module.exports = { calculatePlanCoverage };
