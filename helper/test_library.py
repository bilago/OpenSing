import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import library
import make


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.orig_db = library.DB
        self.orig_index = dict(library._index)
        library.DB = self.tmp / "library.db"
        library._index.update(folder=str(self.tmp), listed=9e12, total=4, missing=[], refreshing=False, off_artist={}, off_title={})
        con = library._connect()
        try:
            con.executemany(
                "INSERT INTO songs (path, root, stamp, id, title, artist, album, duration, ext, kind, brand, words, sort_artist, sort_title, active) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
                [
                    ("a.mp3", str(self.tmp), "1:1", "f0000000001", "Basket Case", "Greenday", "", 180.0, "MP3", "cdg", "SC", "basket case greenday sc", "greenday", "basket case"),
                    ("b.mp3", str(self.tmp), "1:2", "f0000000002", "Longview", "Greenday", "", 200.0, "MP3", "audio", "AMS", "longview greenday ams", "greenday", "longview"),
                    ("c.mp4", str(self.tmp), "1:3", "f0000000003", "Waterloo", "Abba", "", 170.0, "MP4", "video", "", "waterloo abba", "abba", "waterloo"),
                    ("d.mp3", str(self.tmp), "1:4", "f0000000004", "Zombie", "The Cranberries", "", 240.0, "MP3", "cdg", "SF", "zombie the cranberries sf", "the cranberries", "zombie"),
                ],
            )
            con.execute("INSERT INTO songs_fts(songs_fts) VALUES('rebuild')")
            total, off_artist = library._letter_offsets(con, "sort_artist")
            _, off_title = library._letter_offsets(con, "sort_title")
            library._index.update(total=total, off_artist=off_artist, off_title=off_title)
            con.commit()
        finally:
            con.close()

    def tearDown(self):
        library.DB = self.orig_db
        library._index.update(self.orig_index)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_search_and_title_first_ordering(self):
        hits = library.search(str(self.tmp), "greenday")
        self.assertEqual([h["id"] for h in hits], ["f0000000001", "f0000000002"])
        self.assertEqual(library.search(str(self.tmp), "zomb")[0]["title"], "Zombie")
        self.assertEqual(library.search(str(self.tmp), "ams")[0]["id"], "f0000000002")

    def test_browse_sorting_paging_and_filtering(self):
        by_artist = library.browse(str(self.tmp), sort="artist")
        self.assertEqual([s["artist"] for s in by_artist["items"]], ["Abba", "Greenday", "Greenday", "The Cranberries"])
        by_title = library.browse(str(self.tmp), sort="title")
        self.assertEqual([s["title"] for s in by_title["items"]], ["Basket Case", "Longview", "Waterloo", "Zombie"])

        self.assertEqual([s["id"] for s in library.browse(str(self.tmp), q="basket")["items"]], ["f0000000001"])
        self.assertEqual([s["id"] for s in library.browse(str(self.tmp), q="AMS")["items"]], ["f0000000002"])
        self.assertEqual([s["id"] for s in library.browse(str(self.tmp), q="cdg")["items"]], ["f0000000001", "f0000000004"])
        self.assertEqual([s["id"] for s in library.browse(str(self.tmp), q="video")["items"]], ["f0000000003"])

    def test_edit_updates_row_fts_and_offsets(self):
        self.assertEqual(library.edit("f0000000001", "Edited Case", "Alpha Band"), 1)
        self.assertEqual(library.search(str(self.tmp), "basket case"), [])
        edited = library.search(str(self.tmp), "edited case")
        self.assertEqual(len(edited), 1)
        self.assertEqual((edited[0]["title"], edited[0]["artist"]), ("Edited Case", "Alpha Band"))
        self.assertEqual(library.edit("nonexistent", "X", "Y"), 0)

    def test_extract_brand_and_named(self):
        clean_t, clean_a, brand = library.extract_brand("Bohemian Rhapsody [SC Karaoke]", "Queen")
        self.assertEqual((clean_t, clean_a, brand), ("Bohemian Rhapsody", "Queen", "SC"))

        clean_t2, clean_a2, brand2 = library.extract_brand("Somewhere Only We Know [AS Kar", "Keane")
        self.assertEqual((clean_t2, clean_a2, brand2), ("Somewhere Only We Know", "Keane", "AS"))

        clean_t3, clean_a3, brand3 = library.extract_brand("I Don't Know How To Love Him (Karaoke with Lyrics)", "Jesus Christ Superstar")
        self.assertEqual((clean_t3, clean_a3, brand3), ("I Don't Know How To Love Him", "Jesus Christ Superstar", ""))

        parsed = library.named("SF123-04 - Queen - Bohemian Rhapsody", "")
        self.assertEqual(parsed, {"title": "Bohemian Rhapsody", "artist": "Queen"})
        self.assertEqual(library.named("Blink182 - Dammit", ""), {"title": "Dammit", "artist": "Blink182"})

    def test_split_folders(self):
        self.assertEqual(library.split_folders("a\nb\r\na\nc"), ["a", "b", "c"])
        self.assertEqual(library.split_folders(""), [])

    def test_browse_letter_jump_and_pagination(self):
        page1 = library.browse(str(self.tmp), sort="artist", limit=2, page=1)
        self.assertEqual(page1["page"], 1)
        self.assertEqual(page1["pages"], 2)
        self.assertEqual([s["id"] for s in page1["items"]], ["f0000000002", "f0000000004"])

        jump = library.browse(str(self.tmp), letter="T", sort="artist", limit=2)
        self.assertEqual(jump["page"], 1)
        self.assertEqual(jump["anchor"], 1)

    def test_path_of_brand_of_zipped_and_pair(self):
        self.assertEqual(library.path_of(str(self.tmp), "f0000000001"), Path("a.mp3"))
        self.assertIsNone(library.path_of(str(self.tmp), "yt123456789"))
        self.assertEqual(library.brand_of(str(self.tmp), "f0000000001"), "SC")

        zp = self.tmp / "disc.zip"
        with zipfile.ZipFile(zp, "w") as z:
            z.writestr("song.mp3", b"audio")
            z.writestr("song.cdg", b"\x00" * 24)
        self.assertTrue(library.zipped(zp))
        mp3_out, cdg_out = library.pair(zp, self.tmp)
        self.assertEqual((mp3_out.name, cdg_out.name), ("disc.mp3", "disc.cdg"))
        self.assertEqual(mp3_out.read_bytes(), b"audio")
        self.assertEqual(cdg_out.read_bytes(), b"\x00" * 24)

    def test_make_tidy(self):
        self.assertEqual(make.tidy("Song Name (Official Video) [HD]"), "Song Name")
        self.assertEqual(make.tidy("Song Name (Live)"), "Song Name (Live)")
        self.assertEqual(make.tidy("Song Name (Lyrics) | Extra"), "Song Name")

    def test_rescan_reports_progress(self):
        music = self.tmp / "music"
        music.mkdir()
        (music / "Artist - Song.cdg").write_bytes(b"\x00" * 24)
        events = []
        count = library.rescan(str(music), progress=lambda step, done=0, total=0: events.append((step, done, total)))
        self.assertEqual(count, 0)
        self.assertEqual((library._index.get("added"), library._index.get("removed")), (0, 4))
        steps = [e[0] for e in events]
        self.assertTrue(any("Finding files" in s for s in steps), steps)
        self.assertTrue(any("Updating search index" in s for s in steps), steps)


if __name__ == "__main__":
    unittest.main()
