/**
 * Exponentially weighted moving average. The first sample is taken as is; after that
 * value = alpha · sample + (1 − alpha) · value. Higher alpha forgets faster.
 */
export class Ewma {
    alpha;
    v;
    n = 0;
    constructor(alpha) {
        if (!(alpha > 0 && alpha <= 1))
            throw new RangeError(`alpha must be in (0, 1], got ${alpha}`);
        this.alpha = alpha;
    }
    update(sample) {
        if (!Number.isFinite(sample))
            throw new RangeError(`sample must be finite, got ${sample}`);
        this.v = this.v === undefined ? sample : this.alpha * sample + (1 - this.alpha) * this.v;
        this.n++;
        return this.v;
    }
    get value() {
        return this.v;
    }
    get count() {
        return this.n;
    }
}
/** The measured scores of one candidate for one task. */
export class CandidateStats {
    cost;
    latency;
    quality;
    success;
    /** Attempts with a known outcome (success or a provider failure). */
    samples = 0;
    constructor(alpha) {
        this.cost = new Ewma(alpha);
        this.latency = new Ewma(alpha);
        this.quality = new Ewma(alpha);
        this.success = new Ewma(alpha);
    }
    recordSuccess(cost, latencyMs) {
        this.samples++;
        this.success.update(1);
        this.cost.update(cost);
        this.latency.update(latencyMs);
    }
    recordFailure() {
        this.samples++;
        this.success.update(0);
    }
    recordQuality(q) {
        if (!(q >= 0 && q <= 1))
            throw new RangeError(`quality must be in [0, 1], got ${q}`);
        this.quality.update(q);
    }
}
