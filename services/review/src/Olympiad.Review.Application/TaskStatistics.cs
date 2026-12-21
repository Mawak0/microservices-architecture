namespace Olympiad.Review.Application;

public sealed record TaskStatistics(string TaskId, long Attempts, long Decided, long Correct)
{
    public long Pending => Attempts - Decided;
    public decimal SuccessRate => Attempts == 0 ? 0 : (decimal)Correct / Attempts;
}

public interface ITaskStatistics
{
    Task<IReadOnlyList<TaskStatistics>> Read(string gameId, string? taskId, CancellationToken ct);
}
