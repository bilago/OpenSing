"""TV brand: replaces the OpenSing logo on the TV screen with a custom name using opensing.tv_look."""


def setup(opensing):
    settings = opensing.settings

    def apply_look(brand):
        if brand:
            opensing.tv_look("", logo=brand)
        else:
            opensing._looks.clear()

    saved = (settings.get("brand") or "").strip()[:60]
    apply_look(saved)

    def save(values):
        brand = str(values.get("brand") or "").strip()[:60]
        settings.set("brand", brand)
        apply_look(brand)
        return f"TV logo set to '{brand}'." if brand else "TV logo reset to OpenSing."

    def clear(_values):
        settings.set("brand", "")
        apply_look("")
        return "TV logo reset to OpenSing."

    def status():
        brand = (settings.get("brand") or "").strip()[:60]
        return {
            "text": f"Showing '{brand}' on TV" if brand else "Default (OpenSing)",
            "values": {"brand": brand},
        }

    opensing.card(
        note="Shows your own brand or party name instead of OpenSing on the TV screen.",
        fields=[{"name": "brand", "label": "TV brand name", "kind": "text", "placeholder": "e.g. Bananaoke"}],
        actions=[
            {"name": "save", "label": "Save", "run": save, "primary": True},
            {"name": "clear", "label": "Reset to OpenSing", "run": clear},
        ],
        status=status,
    )
