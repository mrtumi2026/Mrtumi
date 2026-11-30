# Third-party software

## Server packages (installed by npm, see package.json)
| Package | License |
|---|---|
| bcryptjs 2.4.3 | MIT |
| ejs 7.0.2 | Apache-2.0 |
| express 4.22.3 | MIT |
| express-session 1.19.0 | MIT |
| multer 2.5.0 | MIT |
| mysql2 3.24.6 | MIT |
| nodemailer 10.6.1 | MIT-0 |

## Browser libraries kept in public/lib
| Library | License | License file |
|---|---|---|
| Bootstrap 5.3.3 | MIT | public/lib/bootstrap/LICENSE |
| jQuery 3.7.1 | MIT | public/lib/jquery/LICENSE.txt |
| toastr 2.1.4 | MIT | http://www.opensource.org/licenses/mit-license.php |
| Font Awesome Free 6.5.2 | CC BY 4.0 (icons), SIL OFL 1.1 (fonts), MIT (code) | public/lib/fontawesome/LICENSE.txt |

## Loaded from outside by some admin pages or by the browser
ApexCharts, Feather Icons and SweetAlert2 (MIT) on some admin pages; Hind Siliguri and Inter fonts (SIL OFL 1.1) from Google Fonts.

To list indirect server packages with their versions: `npm ls --omit=dev --all`.
