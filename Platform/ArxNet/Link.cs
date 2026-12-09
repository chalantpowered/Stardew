using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices.JavaScript;
using Netcode;
using StardewValley;
using StardewValley.Menus;
using StardewValley.Network;

namespace ArxNet;

// One player's connection to the host: two byte queues in memory.
public sealed class Pipe
{
    public readonly string Id;
    public readonly Queue<byte[]> ToServer = new();
    public readonly Queue<byte[]> ToClient = new();
    public bool Open = true;

    public Pipe(string id)
    {
        Id = id;
    }

    public static byte[] Pack(OutgoingMessage message)
    {
        var Stream = new MemoryStream();
        using (var Writer = new BinaryWriter(Stream)) message.Write(Writer);
        return Stream.ToArray();
    }

    public static IncomingMessage Unpack(byte[] bytes)
    {
        var Message = new IncomingMessage();
        Message.Read(new BinaryReader(new MemoryStream(bytes)));
        return Message;
    }
}

// Shared by every split-screen instance: ArxNet's statics are not instanced by the game.
public static class Hub
{
    public static ArxServer Server;
    public static readonly List<Pipe> Waiting = new();
    static int Count;

    public static Pipe Dial()
    {
        var Made = new Pipe("arx-" + ++Count);
        Waiting.Add(Made);
        return Made;
    }
}

public class ArxServer : Server
{
    readonly IGameServer Game;
    readonly List<Pipe> Pipes = new();
    readonly HashSet<Pipe> Introduced = new();
    readonly Dictionary<long, Pipe> Peers = new();

    public ArxServer(IGameServer game) : base(game)
    {
        Game = game;
    }

    public override int connectionsCount => Peers.Count;

    public override void initialize()
    {
        Hub.Server = this;
        Console.WriteLine("[ArxNet] local server up");
    }

    public override void setPrivacy(ServerPrivacy privacy) { }

    public override void stopServer()
    {
        foreach (var Item in Pipes) Item.Open = false;
        Pipes.Clear();
        Peers.Clear();
        Introduced.Clear();
        if (Hub.Server == this) Hub.Server = null;
        Console.WriteLine("[ArxNet] local server stopped");
    }

    public override bool connected() => true;
    public override bool canAcceptIPConnections() => false;
    public override string getUserName(long farmerId) => "";
    public override void setLobbyData(string key, string value) { }
    public override float getPingToClient(long farmerId) => 0;
    public override string getUserId(long farmerId) => Peers.TryGetValue(farmerId, out var Found) ? Found.Id : null;
    public override bool hasUserId(string userId) => Pipes.Any(Item => Item.Id == userId);
    public override bool isConnectionActive(string connectionId) => Pipes.Any(Item => Item.Id == connectionId && Item.Open);

    public override void kick(long disconnectee)
    {
        if (Peers.TryGetValue(disconnectee, out var Found)) Found.Open = false;
    }

    public override void playerDisconnected(long disconnectee)
    {
        if (Peers.Remove(disconnectee, out var Found)) Found.Open = false;
    }

    public override void sendMessage(long peerId, OutgoingMessage message)
    {
        if (Peers.TryGetValue(peerId, out var Found) && Found.Open) Found.ToClient.Enqueue(Pipe.Pack(message));
    }

    static void Deliver(Pipe target, OutgoingMessage message)
    {
        if (target.Open) target.ToClient.Enqueue(Pipe.Pack(message));
    }

    public override void receiveMessages()
    {
        if (Hub.Server == this && Hub.Waiting.Count > 0)
        {
            foreach (var Item in Hub.Waiting)
            {
                Pipes.Add(Item);
                Game.onConnect(Item.Id);
                Console.WriteLine("[ArxNet] " + Item.Id + " connected");
            }
            Hub.Waiting.Clear();
        }

        foreach (var Item in Pipes.ToList())
        {
            if (!Item.Open)
            {
                Drop(Item);
                continue;
            }
            if (Introduced.Add(Item))
            {
                var Target = Item;
                if (!Game.whenGameAvailable(() => Game.sendAvailableFarmhands(Target.Id, Target.Id, Message => Deliver(Target, Message))))
                    Deliver(Target, new OutgoingMessage(Multiplayer.connectionMessage, Game1.player, "Strings\\UI:Client_WaitForHostLoad"));
            }
            while (Item.Open && Item.ToServer.Count > 0) Handle(Item, Item.ToServer.Dequeue());
        }
    }

    void Handle(Pipe source, byte[] bytes)
    {
        var Message = Pipe.Unpack(bytes);
        if (Peers.TryGetValue(Message.FarmerID, out var Owner) && Owner == source)
        {
            Game.processIncomingMessage(Message);
        }
        else if (Message.MessageType == Multiplayer.playerIntroduction)
        {
            NetFarmerRoot Farmer = Link.Current.readFarmer(Message.Reader);
            long Id = Farmer.Value.UniqueMultiplayerID;
            Game.checkFarmhandRequest(source.Id, source.Id, Farmer, Reply => Deliver(source, Reply), () =>
            {
                Peers[Id] = source;
                Console.WriteLine("[ArxNet] " + source.Id + " joined as " + Farmer.Value.Name);
            });
        }
    }

    void Drop(Pipe item)
    {
        Pipes.Remove(item);
        Introduced.Remove(item);
        foreach (var Pair in Peers.Where(Pair => Pair.Value == item).ToList())
        {
            Peers.Remove(Pair.Key);
            Game.playerDisconnected(Pair.Key);
        }
        Game.onDisconnect(item.Id);
        Console.WriteLine("[ArxNet] " + item.Id + " left");
    }
}

public class ArxClient : Client
{
    Pipe Line;

    protected override void connectImpl()
    {
        Line = Hub.Dial();
        hasHandshaked = true;
        Console.WriteLine("[ArxNet] " + Line.Id + " dialing the host");
    }

    protected override void receiveMessagesImpl()
    {
        if (Line == null) return;
        if (!Line.Open)
        {
            if (pendingDisconnect == Multiplayer.DisconnectType.None) pendingDisconnect = Multiplayer.DisconnectType.HostLeft;
            return;
        }
        while (Line.ToClient.Count > 0)
        {
            timeoutTime = null;
            processIncomingMessage(Pipe.Unpack(Line.ToClient.Dequeue()));
        }
    }

    public override void sendMessage(OutgoingMessage message)
    {
        if (Line != null && Line.Open) Line.ToServer.Enqueue(Pipe.Pack(message));
    }

    public override void disconnect(bool neatly = true)
    {
        if (Line != null) Line.Open = false;
        connectionMessage = null;
    }

    public override string getUserID() => Line?.Id ?? "";
    protected override string getHostUserName() => "localhost";
    public override float GetPingToHost() => 0;
}

public class ArxMultiplayer : Multiplayer
{
    public override Server InitServer(Server server)
    {
        if (server is LidgrenServer) return base.InitServer(new ArxServer(Link.GameServerOf(server)));
        return base.InitServer(server);
    }

    public override Client InitClient(Client client)
    {
        if (client is LidgrenClient) return base.InitClient(new ArxClient());
        return base.InitClient(client);
    }
}

public static partial class Link
{
    const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
    static readonly FieldInfo MultiplayerField = typeof(Game1).GetField("multiplayer", Any);
    static readonly FieldInfo GameServerField = typeof(Server).GetField("gameServer", Any);
    static readonly FieldInfo ServersField = typeof(GameServer).GetField("servers", Any);
    static readonly Type Runner = typeof(Game1).Assembly.GetType("StardewValley.GameRunner");
    static readonly FieldInfo RunnerInstance = Runner.GetField("instance", Any);
    static readonly FieldInfo RunnerGames = Runner.GetField("gameInstances", Any);
    static readonly MethodInfo RunnerEach = Runner.GetMethod("ExecuteForInstances", Any);
    static int Instances = 1;

    public static Multiplayer Current => (Multiplayer)MultiplayerField.GetValue(null);

    public static IGameServer GameServerOf(Server server) => (IGameServer)GameServerField.GetValue(server);

    [JSExport]
    public static string Install()
    {
        Ensure(null);
        return "local co-op link installed (" + typeof(Link).Assembly.GetName().Version + ")";
    }

    // Called by the page between frames, never inside a game update.
    [JSExport]
    public static void Tick()
    {
        var Instance = RunnerInstance.GetValue(null);
        // The shipped System.Runtime is trimmed and does not forward ICollection, so use the concrete list.
        var Games = Instance == null ? null : RunnerGames.GetValue(Instance) as List<Game1>;
        int Now = Games?.Count ?? 1;
        if (Now != Instances)
        {
            Console.WriteLine("[ArxNet] split-screen instances " + Instances + " -> " + Now);
            Instances = Now;
        }
        if (Now <= 1)
        {
            Ensure(null);
            return;
        }
        RunnerEach.Invoke(Instance, new object[] { (Action<Game1>)Ensure });
    }

    static void Ensure(Game1 game)
    {
        if (!(MultiplayerField.GetValue(null) is ArxMultiplayer)) MultiplayerField.SetValue(null, new ArxMultiplayer());
        if (Game1.server is GameServer Host && ServersField.GetValue(Host) is List<Server> Servers)
        {
            for (int Index = 0; Index < Servers.Count; Index++)
            {
                if (!(Servers[Index] is LidgrenServer)) continue;
                var Fresh = new ArxServer(Host);
                Fresh.initialize();
                Servers[Index] = Fresh;
                Console.WriteLine("[ArxNet] replaced the Lidgren server in instance " + (game?.instanceIndex.ToString() ?? "0"));
            }
        }
        if (Game1.client is LidgrenClient Old)
        {
            var Fresh = new ArxClient();
            Game1.client = Fresh;
            Replace(Game1.activeClickableMenu, Old, Fresh);
            Replace(TitleMenu.subMenu, Old, Fresh);
            if (Old.connectionStarted) Fresh.connect();
            Console.WriteLine("[ArxNet] replaced a Lidgren client in instance " + (game?.instanceIndex.ToString() ?? "0"));
        }
    }

    static void Replace(IClickableMenu menu, Client old, Client fresh)
    {
        if (menu is FarmhandMenu Farmhands && Farmhands.client == old) Farmhands.client = fresh;
    }
}
