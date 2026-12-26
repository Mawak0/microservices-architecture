using Olympiad.Monitoring;
using Olympiad.Http;
using Olympiad.Materials.Api;
using Olympiad.Workflows.Infrastructure;
using Olympiad.Workflows.Application;

var builder = WebApplication.CreateBuilder(args);
await CompositionRoot.ConfigureAsync(builder, CancellationToken.None);
builder.AddMaterialWorkflows();
builder.AddMonitoring("materials", builder.Configuration.GetValue("Workflows:Enabled", true), storage: (sp, ct) => sp.GetService<Olympiad.Storage.S3.S3Objects>()?.ProbeAsync(ct) ?? Task.CompletedTask);
var app = builder.Build();
app.UseRouting();
app.UseMonitoring();
app.UsePrivateResponses();
app.UseMiddleware<ErrorMiddleware>();
app.UseMiddleware<IdentityMiddleware>();
if(app.Services.GetService<IProcessStore>() is not null) await app.UseWorkflowsAsync();
MaterialEndpoints.Map(app);
MaterialWorklistEndpoints.Map(app);
app.MapGet("/monitoring", (HttpContext context, RuntimeMonitor monitor) =>
{
    context.Actor().Require(Olympiad.Materials.Application.MaterialPermission.Issue);
    return Results.Json(monitor.Report());
});
await app.RunAsync();

public partial class Program;
