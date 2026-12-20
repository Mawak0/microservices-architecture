using Olympiad.Monitoring;
using Olympiad.Materials.Api;

var builder = WebApplication.CreateBuilder(args);
await CompositionRoot.ConfigureAsync(builder, CancellationToken.None);
builder.AddMonitoring("materials", storage: (sp, ct) => sp.GetService<Olympiad.Storage.S3.S3Objects>()?.ProbeAsync(ct) ?? Task.CompletedTask);
var app = builder.Build();
app.UseRouting();
app.UseMonitoring();
app.UseMiddleware<ErrorMiddleware>();
app.UseMiddleware<IdentityMiddleware>();
MaterialEndpoints.Map(app);
app.MapGet("/monitoring", (HttpContext context, RuntimeMonitor monitor) =>
{
    context.Actor().Require(Olympiad.Materials.Application.MaterialPermission.Issue);
    return Results.Json(monitor.Report());
});
await app.RunAsync();

public partial class Program;
