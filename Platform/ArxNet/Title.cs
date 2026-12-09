using System.Linq;
using Microsoft.Xna.Framework;
using StardewValley;
using StardewValley.Menus;

namespace ArxNet;

// This port's title screen shows only New and Load. The game still handles a "Co-op" button
// (it opens the co-op menu), so put one back between Load and the corner buttons. The title
// menu rebuilds its buttons on every resize, so this runs each tick and re-adds it when gone.
public static class Title
{
    const int Width = 74;
    const int Height = 58;
    const int Gap = 8;

    public const string JoinPrompt = "Enter the host's farm code";

    public static void Ensure()
    {
        // The co-op menu's join box asks for an IP address; online it takes the host's farm code.
        if (TitleMenu.subMenu is TitleTextInputMenu Input && Input.context == "join_menu" && Input.title != JoinPrompt) Input.title = JoinPrompt;
        if (!(Game1.activeClickableMenu is TitleMenu Menu) || Menu.buttons == null || Menu.titleButtonsTexture == null) return;
        if (Menu.buttons.Any(Button => Button.name == "Co-op")) return;
        var New = Menu.buttons.FirstOrDefault(Button => Button.name == "New");
        var Load = Menu.buttons.FirstOrDefault(Button => Button.name == "Load");
        if (New == null || Load == null || Menu.buttons.Count != 2) return;

        int Zoom = TitleMenu.pixelZoom;
        int Step = (Width + Gap) * Zoom;
        // The buttons slide in from where setUpIcons put them; keep that offset while re-centring.
        int Shift = New.bounds.X - (Menu.width / 2 - (Width * 2 + Gap) * Zoom / 2);
        int Left = Menu.width / 2 - (Width * 3 + Gap * 2) * Zoom / 2 + Shift;
        New.bounds.X = Left;
        Load.bounds.X = Left + Step;
        Load.rightNeighborID = TitleMenu.region_coopButton;
        Menu.buttons.Add(new ClickableTextureComponent("Co-op", new Rectangle(Left + Step * 2, Load.bounds.Y, Width * Zoom, Height * Zoom), null, "", Menu.titleButtonsTexture, new Rectangle(148, 187, Width, Height), Zoom)
        {
            myID = TitleMenu.region_coopButton,
            leftNeighborID = TitleMenu.region_loadButton,
            rightNeighborID = TitleMenu.region_languagesButton,
            upNeighborID = TitleMenu.region_muteMusic
        });
    }
}
