import { getString } from "../utils/locale";
import { preparePreferenceTarget } from "./preferenceCards";

export type LibrarySelection = { window: Window; items: Zotero.Item[] };

function menuSelection(
    context: _ZoteroTypes.MenuManager.LibraryMenuContext,
): LibrarySelection {
    // Zotero 11 can have a different selection in each window and library tab.
    const window = context.menuElem.ownerDocument.defaultView!;
    return {
        window,
        items: context.items ?? window.ZoteroPane.getSelectedItems(),
    };
}

export class PDF2zhBasicFactory {
    static paneID = "pdf2zhpro-preferences";
    static async registerPrefs() {
        await Zotero.PreferencePanes.register({
            id: this.paneID,
            pluginID: addon.data.config.addonID,
            src: rootURI + "content/preferences.xhtml",
            label: getString("prefs-title"),
            image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.svg`,
        });
    }

    static openPrefs(target = "service-summary") {
        preparePreferenceTarget(target);
        Zotero.Utilities.Internal.openPreferences(this.paneID, {
            scrollTo: `#zotero-prefpane-${addon.data.config.addonRef}-${target}`,
        });
    }
}

export class PDF2zhUIFactory {
    private static registeredMenuID: string | false = false;

    static registerRightClickMenuItem() {
        if (this.registeredMenuID) return;
        const menuIcon = `chrome://${addon.data.config.addonRef}/content/icons/favicon@0.5x.svg`;
        const menuPrefix = `zotero-itemmenu-${addon.data.config.addonRef}`;
        this.registeredMenuID = Zotero.MenuManager.registerMenu({
            menuID: menuPrefix,
            pluginID: addon.data.config.addonID,
            target: "main/library/item",
            menus: [
                {
                    menuType: "submenu",
                    icon: menuIcon,
                    onShowing: (_event, context) => {
                        context.menuElem.setAttribute(
                            "label",
                            "zotero-pdf2zh-pro",
                        );
                    },
                    menus: [
                        {
                            menuType: "menuitem",
                            icon: menuIcon,
                            onShowing: (_event, context) => {
                                context.menuElem.setAttribute(
                                    "label",
                                    `zotero-pdf2zh-pro: ${getString("prefs-menu-translate")}`,
                                );
                            },
                            onCommand: (_event, context) =>
                                addon.hooks.onDialogEvents(
                                    "translatePDF",
                                    undefined,
                                    menuSelection(context),
                                ),
                        },
                        {
                            menuType: "menuitem",
                            icon: menuIcon,
                            onShowing: (_event, context) => {
                                context.menuElem.setAttribute(
                                    "label",
                                    `zotero-pdf2zh-pro: ${getString("prefs-menu-tasks")}`,
                                );
                            },
                            onCommand: () =>
                                addon.hooks.onDialogEvents("openTaskManager"),
                        },
                        {
                            menuType: "menuitem",
                            onShowing: (_event, context) =>
                                context.menuElem.setAttribute(
                                    "label",
                                    getString("trial-menu"),
                                ),
                            onCommand: (_event, context) =>
                                addon.hooks.onDialogEvents(
                                    "pageTrial",
                                    undefined,
                                    menuSelection(context),
                                ),
                        },
                        {
                            menuType: "submenu",
                            onShowing: (_event, context) => {
                                context.menuElem.setAttribute(
                                    "label",
                                    getString("export-title"),
                                );
                            },
                            menus: (["md", "json", "txt"] as const).map<
                                _ZoteroTypes.MenuManager.MenuData<_ZoteroTypes.MenuManager.LibraryMenuContext>
                            >((format) => ({
                                menuType: "menuitem",
                                onShowing: (_event, context) => {
                                    context.menuElem.setAttribute(
                                        "label",
                                        getString(`export-format-${format}`),
                                    );
                                },
                                onCommand: (_event, context) =>
                                    addon.hooks.onDialogEvents(
                                        "exportDocument",
                                        format,
                                        menuSelection(context),
                                    ),
                            })),
                        },
                        {
                            menuType: "menuitem",
                            onShowing: (_event, context) => {
                                context.menuElem.setAttribute(
                                    "label",
                                    getString("notice-help-title"),
                                );
                            },
                            onCommand: () =>
                                addon.hooks.onDialogEvents("openNoticeHelp"),
                        },
                    ],
                },
            ],
        });
    }
}
