"""Verify the assembled desktop language packs without logging translations or profile data."""
import argparse
import hashlib
import re
import sys
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("browser", type=Path)
    args = parser.parse_args()
    src = args.source.resolve()
    sys.path.insert(0, str(src / "tools/grit"))
    from grit.format import data_pack
    generated = src / "out/Default"
    packaged = args.browser.resolve().parent
    count = 0
    for language in ("ru", "en-US", "en-GB"):
        relative = Path("locales") / (language + ".pak")
        if language == "en-GB" and not (packaged/relative).exists():
            continue
        pack = generated / relative
        assert hashlib.sha256(pack.read_bytes()).digest() == hashlib.sha256((packaged / relative).read_bytes()).digest(), language
        names = {int(i):name for name, i, _ in (line.split(",", 2) for line in
                 Path(str(pack)+".info").read_text("utf8").splitlines() if line.startswith("IDS_"))}
        content = data_pack.ReadDataPack(str(pack)).resources
        strings = {names[n]:v.decode("utf8", "replace") for n, v in content.items() if n in names}
        # Preserve upstream project names and author attribution in these resources.
        allowed = {"IDS_ABOUT_VERSION_COMPANY_NAME", "IDS_ABOUT_VERSION_COPYRIGHT",
                   "IDS_VERSION_UI_LICENSE", "IDS_SETTINGS_GLIC_INLINE_CUE_MENU_PREVIEW_TEXT",
                   "IDS_ABOUT_TERMS_OF_SERVICE", "IDS_PRODUCT_OS_NAME", "IDS_ABOUT_VERSION_LINUX_DISTRO"}
        leftovers = [name for name, value in strings.items() if "Chromium" in value and name not in allowed
                     and not re.search("CHROMEOS|LICENSE|CREDITS|COPYRIGHT|OPEN_SOURCE|CHROMIUM_PROJECT", name)]
        assert not leftovers, (language, leftovers[:25])
        license_text = strings["IDS_VERSION_UI_LICENSE"]
        assert ("HrenOvium" in license_text and ">Chromium</a>" in license_text and
                all(x in license_text for x in ("$1", "$2", "$3"))), language
        assert "Chromium" in strings["IDS_ABOUT_VERSION_COMPANY_NAME"]
        marked = [k for k, v in strings.items() if "HrenOvium" in v]
        assert len(marked) > 100, language
        print("PASS", language, len(strings), "strings,", len(marked), "product labels and messages. Credits preserved.")
        count += 1
    assert count >= 2


if __name__ == "__main__":
    main()
