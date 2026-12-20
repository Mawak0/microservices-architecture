namespace Olympiad.Monitoring;

// The baseline is fitted once per profile. Live points never change its limits.
public sealed record Baseline(double Center, double Sigma, int Samples);
public sealed record Reading(double Value, double Lower, double Center, double Upper, string? Signal);

public static class Shewhart
{
    public const int Minimum = 40;

    // Individuals chart: sigma estimated from the average two-point moving range.
    public static Baseline Fit(IReadOnlyList<double> values)
    {
        if (values.Count < Minimum || values.Any(x => !double.IsFinite(x)))
            throw new ArgumentException("Insufficient or invalid baseline");
        var mr = values.Skip(1).Zip(values, (x, y) => Math.Abs(x - y)).Average();
        return new(values.Average(), mr / 1.128, values.Count);
    }

    public static string? Signal(IReadOnlyList<double> z)
    {
        if (z.Count == 0) return null;
        if (Math.Abs(z[^1]) > 3) return z[^1] > 0 ? "above-3sigma" : "below-3sigma";
        foreach (var side in new[] { -1, 1 })
        {
            if (z.Count >= 9 && z.TakeLast(9).All(x => side * x > 0)) return "shift-9";
            if (z.Count >= 6 && Enumerable.Range(z.Count - 5, 5)
                    .All(i => side * (z[i] - z[i - 1]) > 0)) return "trend-6";
            if (z.Count >= 3 && z.TakeLast(3).Count(x => side * x > 2) >= 2) return "two-of-three";
            if (z.Count >= 5 && z.TakeLast(5).Count(x => side * x > 1) >= 4) return "four-of-five";
        }
        return null;
    }
}

public sealed class Chart(bool log = false, bool proportion = false)
{
    private readonly List<double> training = [];
    private readonly Queue<double> recent = new();
    private long failures, requests;
    public Baseline? Reference { get; private set; }
    public Reading? Last { get; private set; }
    public int Samples => Reference?.Samples ?? training.Count;

    public void Restore(Baseline reference)
    {
        Reference = reference;
        training.Clear();
        recent.Clear();
        Last = null;
    }

    public Reading? Observe(double value, int volume = 1)
    {
        if (!double.IsFinite(value) || value < 0 || volume <= 0 || (proportion && value > volume))
            throw new ArgumentOutOfRangeException(nameof(value));
        double Transform(double x) => log ? Math.Log(1 + x) : x;
        double Back(double x) => Math.Clamp(log ? Math.Exp(x) - 1 : x, 0, proportion ? 1 : double.MaxValue);
        var x = Transform(proportion ? value / volume : value);
        if (Reference is not { } b)
        {
            training.Add(x);
            if (proportion) { failures += (long)value; requests += volume; }
            if (training.Count == Shewhart.Minimum)
                Reference = proportion
                    ? new Baseline((double)failures / requests, 0, training.Count)
                    : Shewhart.Fit(training);
            return null;
        }
        var sigma = proportion ? Math.Sqrt(b.Center * (1 - b.Center) / volume) : b.Sigma;
        // A constant reference (e.g. zero errors) has no estimable dispersion.
        var z = sigma > 0 ? (x - b.Center) / sigma : Math.Sign(x - b.Center) * 4;
        if (recent.Count == 9) recent.Dequeue();
        recent.Enqueue(z);
        return Last = new(Back(x), Back(b.Center - 3 * sigma), Back(b.Center),
            Back(b.Center + 3 * sigma), Shewhart.Signal(recent.ToArray()));
    }
}
