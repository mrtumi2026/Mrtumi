-- The shop is a marketplace, not only grocery and gifts. Replace the old brand wording in
-- saved site settings (site name, tagline, SEO, banner text, messages). Only the wording is
-- replaced; any other text an admin wrote stays as it is.
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'Mr. Tumi Grocery & Gift | মি. তুমি গ্রোসারি অ্যান্ড গিফট', 'Mr. Tumi | মি. তুমি') WHERE `setting_value` LIKE '%গ্রোসারি অ্যান্ড গিফট%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'নিত্যপ্রয়োজনীয় গ্রোসারি ও প্রিয়জনের উপহার — বিশ্বস্ত ডেলিভারিতে ঘরে বসেই', 'বাংলাদেশের বিশ্বস্ত অনলাইন মার্কেটপ্লেস — সেরা বিক্রেতাদের পণ্য ঘরে বসেই') WHERE `setting_value` LIKE '%নিত্যপ্রয়োজনীয় গ্রোসারি ও প্রিয়জনের উপহার%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'তাজা গ্রোসারি ও প্রিমিয়াম গিফট শপ', 'বিশ্বস্ত অনলাইন মার্কেটপ্লেস') WHERE `setting_value` LIKE '%তাজা গ্রোসারি ও প্রিমিয়াম গিফট শপ%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'তাজা গ্রোসারি, উপহার সামগ্রী ও কম্বো প্যাকে দ্রুত হোম ডেলিভারি সারা বাংলাদেশে।', 'যাচাইকৃত বিক্রেতাদের সেরা পণ্য, সারা বাংলাদেশে হোম ডেলিভারি।') WHERE `setting_value` LIKE '%তাজা গ্রোসারি, উপহার সামগ্রী%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'নিত্যপ্রয়োজনীয় গ্রোসারি, প্রিমিয়াম গিফট হ্যাম্পার ও কম্বো প্যাক অর্ডার করুন সারা বাংলাদেশে হোম ডেলিভারিতে।', 'বাংলাদেশের অনলাইন মার্কেটপ্লেসে যাচাইকৃত বিক্রেতাদের পণ্য অর্ডার করুন, সারা দেশে হোম ডেলিভারিতে।') WHERE `setting_value` LIKE '%প্রিমিয়াম গিফট হ্যাম্পার%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'Mr. Tumi Grocery & Gift, মি. তুমি, গ্রোসারি, গিফট বক্স, অনলাইন শপ বাংলাদেশ', 'Mr. Tumi, মি. তুমি, অনলাইন মার্কেটপ্লেস, অনলাইন শপ বাংলাদেশ') WHERE `setting_value` LIKE '%Mr. Tumi Grocery & Gift, %';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'মি. তুমি গ্রোসারি অ্যান্ড গিফট-এ', 'মি. তুমি-তে') WHERE `setting_value` LIKE '%গ্রোসারি অ্যান্ড গিফট-এ%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'মি. তুমি গ্রোসারি অ্যান্ড গিফট', 'মি. তুমি') WHERE `setting_value` LIKE '%মি. তুমি গ্রোসারি অ্যান্ড গিফট%';
UPDATE `settings` SET `setting_value` = REPLACE(`setting_value`, 'Mr. Tumi Grocery & Gift', 'Mr. Tumi') WHERE `setting_value` LIKE '%Mr. Tumi Grocery & Gift%';
