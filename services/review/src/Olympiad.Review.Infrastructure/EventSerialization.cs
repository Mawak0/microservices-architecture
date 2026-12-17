using System.Text.Json;
using Olympiad.Review.Application;
namespace Olympiad.Review.Infrastructure;
internal static class EventSerialization
{
    public static string Serialize(ReviewEvent message) => JsonSerializer.Serialize(new
    {
        message.EventId,
        message.Type,
        message.OccurredAt,
        message.AggregateId,
        Data = JsonSerializer.SerializeToElement(message.Data, message.Data.GetType(), DatabaseScope.Json)
    }, DatabaseScope.Json);
    public static ReviewEvent Deserialize(string value)
    {
        using var document = JsonDocument.Parse(value); var root = document.RootElement;
        var type = root.GetProperty("type").GetString()!;
        var dataType = type switch
        {
            "VerdictIssued" or "VerdictCorrected" => typeof(VerdictEventData),
            "AppealOpened" or "AppealResolved" => typeof(AppealEventData),
            "AppealUsageReturned" => typeof(ReturnedUsageData),
            "VerdictWithdrawnForRetake" => typeof(WithdrawnVerdictData),
            "AllChecksCompleted" => typeof(CompletionEventData),
            _ => throw new InvalidOperationException("Unknown outbox event type.")
        };
        return new(root.GetProperty("eventId").GetString()!, type,
            root.GetProperty("occurredAt").GetDateTimeOffset(), root.GetProperty("aggregateId").GetString()!,
            (EventData)root.GetProperty("data").Deserialize(dataType, DatabaseScope.Json)!);
    }
}
internal sealed class EventOutbox(DatabaseScope database) : IEventOutbox
{
    public void Add(ReviewEvent message)
    {
        var caseId = message.Data switch
        {
            VerdictEventData verdict => verdict.CheckId,
            WithdrawnVerdictData withdrawn => withdrawn.CheckId,
            AppealEventData appeal => appeal.CheckId,
            ReturnedUsageData usage => CheckForAppeal(usage.AppealId),
            CompletionEventData => null,
            _ => throw new InvalidOperationException("Unknown outbox event scope.")
        };
        database.Execute(
            "INSERT INTO outbox(event_id,message,game_id,case_id) VALUES(@id,@message,@game,@case)",
            ("@id", message.EventId), ("@message", EventSerialization.Serialize(message)),
            ("@game", message.Data.GameId), ("@case", caseId));
    }

    private string CheckForAppeal(string appealId)
    {
        using var command = database.Command("SELECT check_id FROM appeals WHERE id=@id", ("@id", appealId));
        return command.ExecuteScalar() as string ??
            throw new InvalidOperationException("Cannot return usage for an unknown appeal.");
    }
}
