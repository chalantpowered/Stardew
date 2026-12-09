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

// One player's connection to the host: two byte queues. Local pipes stay in memory;
// remote pipes are flushed to the page each tick and filled by it (see Wire).
public sealed class Pipe
{
    public readonly string Id;
    public readonly Queue<byte[]> ToServer = new();
    public readonly Queue<byte[]> ToClient = new();
    public bool Open = true;

    // The page's peer id for an online pipe, null for a split-screen one.
    public readonly string Remote;
    // True on the host's end of an online pipe, false on a farmhand's.
    public readonly bool ServerSide;
    // Online pipes carry nothing until the page reports the channel open.
    public bool Live;

    public Pipe(string id, string remote = null, bool serverSide = false)
    {
        Id = id;
        Remote = remote;
        ServerSide = serverSide;
        Live = remote == null;
    }

    public Queue<byte[]> Outbox => ServerSide ? ToClient : ToServer;
    public Queue<byte[]> Inbox => ServerSide ? ToServer : ToClient;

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
    public static readonly Dictionary<string, Pipe> Remote = new();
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
        Console.WriteLine("[ArxNet] server up");
    }

    public override void setPrivacy(ServerPrivacy privacy) { }

    public override void stopServer()
    {
        foreach (var Item in Pipes) Item.Open = false;
        Pipes.Clear();
        Peers.Clear();
        Introduced.Clear();
        if (Hub.Server == this) Hub.Server = null;
        Console.WriteLine("[ArxNet] server stopped");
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

// A farmhand's connection: to the split-screen host in memory, or to an online room by code.
public class ArxClient : Client
{
    readonly string Room;
    Pipe Line;
    bool Reached;

    public ArxClient(string room = null)
    {
        Room = room;
    }

    protected override void connectImpl()
    {
        if (Room == null)
        {
            Line = Hub.Dial();
            hasHandshaked = true;
            Console.WriteLine("[ArxNet] " + Line.Id + " dialing the host");
            return;
        }
        if (Hub.Remote.TryGetValue(Wire.HostPeer, out var Stale)) Stale.Open = false;
        Line = new Pipe("online", Wire.HostPeer, serverSide: false);
        Hub.Remote[Wire.HostPeer] = Line;
        Wire.Client = this;
        connectionMessage = "Finding farm " + Room + "...";
        Console.WriteLine("[ArxNet] joining online farm " + Room);
        if (!Wire.Join(Room)) Fail("Online play is not set up in this launcher.");
    }

    // Called by Wire when the page reports the host's channel open.
    public void Opened()
    {
        Reached = true;
        hasHandshaked = true;
        connectionMessage = null;
        timeoutTime = null;
        Console.WriteLine("[ArxNet] reached online farm " + Room);
    }

    // Called by Wire when the page reports the host's channel closed or never opened.
    public void Fail(string reason)
    {
        if (Line != null) Line.Open = false;
        if (!Reached) connectionMessage = reason;
        Console.WriteLine("[ArxNet] online farm " + Room + ": " + reason);
    }

    protected override void receiveMessagesImpl()
    {
        if (Line == null) return;
        if (!Line.Open)
        {
            if (Room == null || Reached)
            {
                if (pendingDisconnect == Multiplayer.DisconnectType.None) pendingDisconnect = Multiplayer.DisconnectType.HostLeft;
            }
            // An online join that never connected keeps its message on screen until the player backs out.
            else timeoutTime = null;
            return;
        }
        if (!Line.Live) return;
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
        if (Wire.Client == this) Wire.Client = null;
        connectionMessage = null;
    }

    public override string getUserID() => Line?.Id ?? "";
    protected override string getHostUserName() => Room ?? "localhost";
    public override float GetPingToHost() => 0;
}

public class ArxMultiplayer : Multiplayer
{
    public override Server InitServer(Server server)
    {
        if (server is LidgrenServer) return base.InitServer(new ArxServer(Link.GameServerOf(server)));
        return base.InitServer(server);
    }

    // The co-op menu's "join by address" box builds a Lidgren client; a room code there means online.
    public override Client InitClient(Client client)
    {
        if (client is LidgrenClient Lidgren) return base.InitClient(new ArxClient(Wire.RoomCode(Lidgren.address)));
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
        return "co-op link installed (" + typeof(Link).Assembly.GetName().Version + ")";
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
        if (Now <= 1) Ensure(null);
        else RunnerEach.Invoke(Instance, new object[] { (Action<Game1>)Ensure });
        Wire.Flush();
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
            var Fresh = new ArxClient(Wire.RoomCode(Old.address));
            Game1.client = Fresh;
            Replace(Game1.activeClickableMenu, Old, Fresh);
            Replace(TitleMenu.subMenu, Old, Fresh);
            if (Old.connectionStarted) Fresh.connect();
            Console.WriteLine("[ArxNet] replaced a Lidgren client in instance " + (game?.instanceIndex.ToString() ?? "0"));
        }
        if (game == null || game.instanceIndex == 0)
        {
            Title.Ensure();
            Wire.Advertise();
        }
    }

    static void Replace(IClickableMenu menu, Client old, Client fresh)
    {
        if (menu is FarmhandMenu Farmhands && Farmhands.client == old) Farmhands.client = fresh;
    }

    // The page reports an online peer's channel open: a farmhand on the host, or the host on a farmhand.
    [JSExport]
    public static void PeerOpen(string peer)
    {
        try { Wire.Opened(peer); }
        catch (Exception Failure) { Console.WriteLine("[ArxNet] peer open failed: " + Failure); }
    }

    [JSExport]
    public static void PeerData(string peer, byte[] frame)
    {
        try { Wire.Received(peer, frame); }
        catch (Exception Failure) { Console.WriteLine("[ArxNet] peer data failed: " + Failure); }
    }

    [JSExport]
    public static void PeerClose(string peer, string reason)
    {
        try { Wire.Closed(peer, reason); }
        catch (Exception Failure) { Console.WriteLine("[ArxNet] peer close failed: " + Failure); }
    }
}
